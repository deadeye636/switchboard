// The Windows job object of one session (#986). `src/app/session-job.js` is the only caller and says when each of these runs.
//
// A job holds a process and everything that descends from it, whoever of them is still alive. Windows keeps the list, so no pid of a dead
// parent has to be followed and no process of somebody else can be in it. Six functions, all of them quick and on the calling thread:
//
//   open(pid)                  -> a job with that process in it, or null when Windows refuses
//   members(job)               -> the pids in it
//   commandLine(pid)           -> what that process was started with, or null
//   attached(job, pid)         -> the pids in it that share that process's console, itself included
//   end(job, clis, spared)     -> one pass that ends them: { ended, kept }. A program with a window the user can see stays, with what it
//                                 started and with the Node program that started it, whose end would take it along. A pid in `spared`
//                                 stays, with what it started. A pid in `clis` never does.
//   leave(jobs)                -> just before the app exits: what is still in these jobs runs on. True when something was.
//
// Why `leave` is needed: Node puts every program it starts into one job of its own, which ends them when the app exits. A program those
// start leaves that job by itself, but not when a session job is in between. So without it a window that a Stop had left open would close
// with the app. It ends what else is in Node's job, as the exit would have, and then takes the ending away from that job.
//
// The job allows nobody to leave (no JOB_OBJECT_LIMIT_BREAKAWAY_OK): Git Bash leaves one that does, and then nothing is in it (measured).
// It has no JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE either: a CLI that ends by itself leaves its programs running, as it always did, and closing
// the handle must not change that.
#include <node_api.h>
#include <windows.h>
#include <winternl.h>
#include <dwmapi.h>
#include <tlhelp32.h>
#include <cwchar>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace {

void CloseJob(napi_env, void* data, void*) {
  if (data) CloseHandle(static_cast<HANDLE>(data));
}

napi_value Null(napi_env env) {
  napi_value v;
  napi_get_null(env, &v);
  return v;
}

napi_value Number(napi_env env, DWORD n) {
  napi_value v;
  napi_create_uint32(env, n, &v);
  return v;
}

// The arguments: a job and, where `pid` is asked for, a pid.
bool Arguments(napi_env env, napi_callback_info info, HANDLE* job, DWORD* pid) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok) return false;
  size_t next = 0;
  if (job) {
    void* data = nullptr;
    if (argc < 1 || napi_get_value_external(env, argv[0], &data) != napi_ok || !data) return false;
    *job = static_cast<HANDLE>(data);
    next = 1;
  }
  if (pid) {
    uint32_t n = 0;
    if (argc <= next || napi_get_value_uint32(env, argv[next], &n) != napi_ok) return false;
    *pid = n;
  }
  return true;
}

std::vector<DWORD> Members(HANDLE job) {
  std::vector<DWORD> out;
  for (DWORD room = 256; room <= 65536; room *= 4) {
    std::vector<BYTE> buffer(sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) + room * sizeof(ULONG_PTR));
    auto* list = reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(buffer.data());
    if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, list, static_cast<DWORD>(buffer.size()), nullptr)) {
      if (GetLastError() == ERROR_MORE_DATA) continue;
      break;
    }
    for (DWORD i = 0; i < list->NumberOfProcessIdsInList; i++) out.push_back(static_cast<DWORD>(list->ProcessIdList[i]));
    break;
  }
  return out;
}

using QueryProcess = NTSTATUS(NTAPI*)(HANDLE, ULONG, PVOID, ULONG, PULONG);

QueryProcess NtQuery() {
  static const auto query = reinterpret_cast<QueryProcess>(reinterpret_cast<void*>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess")));
  return query;
}

// One kind of information about a process that the documented functions do not give. Empty when Windows does not either.
std::vector<BYTE> Query(HANDLE process, ULONG kind) {
  const QueryProcess query = NtQuery();
  std::vector<BYTE> buffer(4096);
  for (int tries = 0; query && tries < 8; tries++) {
    ULONG needed = 0;
    const NTSTATUS status = query(process, kind, buffer.data(), static_cast<ULONG>(buffer.size()), &needed);
    if (status >= 0) return buffer;
    // STATUS_INFO_LENGTH_MISMATCH, STATUS_BUFFER_TOO_SMALL, STATUS_BUFFER_OVERFLOW
    if (status != static_cast<NTSTATUS>(0xC0000004) && status != static_cast<NTSTATUS>(0xC0000023) && status != static_cast<NTSTATUS>(0x80000005)) break;
    buffer.resize((needed > buffer.size() ? needed : buffer.size() * 2) + 1024);
  }
  return {};
}

constexpr ULONG kCommandLine = 60;   // ProcessCommandLineInformation: a UNICODE_STRING and its text
constexpr ULONG kConsoleHost = 49;   // ProcessConsoleHostProcess: a pid
constexpr ULONG kHandles = 51;       // ProcessHandleInformation: the two structures below

// The process that serves this one's console, 0 without a console.
DWORD ConsoleHost(DWORD pid) {
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) return 0;
  ULONG_PTR host = 0;
  const QueryProcess query = NtQuery();
  if (!query || query(process, kConsoleHost, &host, sizeof(host), nullptr) < 0) host = 0;
  CloseHandle(process);
  return static_cast<DWORD>(host & ~static_cast<ULONG_PTR>(3));  // the two low bits are flags
}

struct HandleEntry {
  HANDLE value;
  ULONG_PTR handles, pointers;
  ULONG access, type, attributes, reserved;
};
struct HandleList {
  ULONG_PTR count, reserved;
  HandleEntry entries[1];
};

// The jobs of others this process holds a handle of. A handle of a job of ours says which type number a job has.
std::vector<HANDLE> OtherJobs(const std::vector<HANDLE>& ours) {
  std::vector<HANDLE> out;
  const std::vector<BYTE> buffer = Query(GetCurrentProcess(), kHandles);
  if (buffer.empty() || ours.empty()) return out;
  const auto* list = reinterpret_cast<const HandleList*>(buffer.data());
  ULONG type = 0;
  for (ULONG_PTR i = 0; i < list->count; i++) if (list->entries[i].value == ours[0]) type = list->entries[i].type;
  const std::unordered_set<HANDLE> known(ours.begin(), ours.end());
  for (ULONG_PTR i = 0; type && i < list->count; i++) {
    if (list->entries[i].type == type && !known.count(list->entries[i].value)) out.push_back(list->entries[i].value);
  }
  return out;
}

// Ends a member of the job. The pid may have changed hands since the list was read.
bool EndMember(HANDLE job, DWORD pid) {
  HANDLE process = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) return false;
  BOOL inside = FALSE;
  const bool ended = IsProcessInJob(process, job, &inside) && inside && TerminateProcess(process, 1);
  CloseHandle(process);
  return ended;
}

// A window somebody can work in: shown (a minimised one is), of some size, not a tool tip or an overlay, not hidden by the desktop
// (a suspended store app), and not the window a pseudo console keeps for its programs.
BOOL CALLBACK OnWindow(HWND window, LPARAM param) {
  if (!IsWindowVisible(window) || (GetWindowLongPtrW(window, GWL_EXSTYLE) & WS_EX_TOOLWINDOW)) return TRUE;
  RECT r;
  if (!GetWindowRect(window, &r) || r.right <= r.left || r.bottom <= r.top) return TRUE;
  DWORD cloaked = 0;
  if (SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return TRUE;
  wchar_t name[64] = L"";
  GetClassNameW(window, name, 64);
  if (wcscmp(name, L"PseudoConsoleWindow") == 0) return TRUE;
  DWORD pid = 0;
  GetWindowThreadProcessId(window, &pid);
  if (pid) reinterpret_cast<std::unordered_set<DWORD>*>(param)->insert(pid);
  return TRUE;
}

// The members that stay: the spared ones and those with a window, what they started, and the Node programs right above a window.
std::unordered_set<DWORD> Staying(const std::vector<DWORD>& members, const std::unordered_set<DWORD>& clis, const std::unordered_set<DWORD>& spared) {
  std::unordered_set<DWORD> windowed;
  EnumWindows(OnWindow, reinterpret_cast<LPARAM>(&windowed));
  std::unordered_set<DWORD> stay;
  for (DWORD pid : members) if (!clis.count(pid) && (windowed.count(pid) || spared.count(pid))) stay.insert(pid);
  if (stay.empty()) return stay;
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE) return stay;
  std::unordered_map<DWORD, DWORD> parent;
  std::unordered_set<DWORD> node;
  PROCESSENTRY32W entry;
  entry.dwSize = sizeof(entry);
  for (BOOL more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry)) {
    parent[entry.th32ProcessID] = entry.th32ParentProcessID;
    if (_wcsicmp(entry.szExeFile, L"node.exe") == 0) node.insert(entry.th32ProcessID);
  }
  CloseHandle(snapshot);
  for (size_t before = 0; before != stay.size();) {
    before = stay.size();
    for (DWORD pid : members) {
      auto p = parent.find(pid);
      if (!clis.count(pid) && p != parent.end() && stay.count(p->second)) stay.insert(pid);
    }
  }
  const std::unordered_set<DWORD> inside(members.begin(), members.end());
  for (DWORD pid : members) {
    if (!windowed.count(pid) || !stay.count(pid)) continue;
    // Node ends what it has started itself when it ends. Anything else above a window ends like the rest: it has no window to show for it.
    for (auto p = parent.find(pid); p != parent.end() && inside.count(p->second) && node.count(p->second) && !clis.count(p->second); p = parent.find(p->second)) {
      if (!stay.insert(p->second).second) break;
    }
  }
  // Without the process that serves its console a program that stays could not write to it any more.
  const std::vector<DWORD> consoles(stay.begin(), stay.end());
  for (DWORD pid : consoles) {
    const DWORD host = ConsoleHost(pid);
    if (host && inside.count(host)) stay.insert(host);
  }
  return stay;
}

// The numbers of the array at this place of the arguments.
std::unordered_set<DWORD> Pids(napi_env env, napi_callback_info info, size_t at) {
  std::unordered_set<DWORD> out;
  size_t argc = 3;
  napi_value argv[3];
  uint32_t count = 0;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc <= at || napi_get_array_length(env, argv[at], &count) != napi_ok) return out;
  for (uint32_t n = 0; n < count; n++) {
    napi_value item;
    uint32_t pid = 0;
    if (napi_get_element(env, argv[at], n, &item) == napi_ok && napi_get_value_uint32(env, item, &pid) == napi_ok) out.insert(pid);
  }
  return out;
}

napi_value Open(napi_env env, napi_callback_info info) {
  DWORD pid = 0;
  if (!Arguments(env, info, nullptr, &pid) || !pid) return Null(env);
  HANDLE process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, FALSE, pid);
  if (!process) return Null(env);
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  bool ok = job && AssignProcessToJobObject(job, process);
  CloseHandle(process);
  napi_value out;
  if (!ok || napi_create_external(env, job, CloseJob, nullptr, &out) != napi_ok) {
    if (job) CloseHandle(job);
    return Null(env);
  }
  return out;
}

napi_value MembersOf(napi_env env, napi_callback_info info) {
  HANDLE job = nullptr;
  napi_value out;
  napi_create_array(env, &out);
  if (!Arguments(env, info, &job, nullptr)) return out;
  uint32_t i = 0;
  for (DWORD pid : Members(job)) napi_set_element(env, out, i++, Number(env, pid));
  return out;
}

napi_value Attached(napi_env env, napi_callback_info info) {
  HANDLE job = nullptr;
  DWORD pid = 0;
  napi_value out;
  napi_create_array(env, &out);
  if (!Arguments(env, info, &job, &pid)) return out;
  const DWORD host = ConsoleHost(pid);
  uint32_t i = 0;
  if (host) for (DWORD member : Members(job)) if (ConsoleHost(member) == host) napi_set_element(env, out, i++, Number(env, member));
  return out;
}

napi_value CommandLine(napi_env env, napi_callback_info info) {
  DWORD pid = 0;
  if (!Arguments(env, info, nullptr, &pid) || !pid) return Null(env);
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) return Null(env);
  const std::vector<BYTE> buffer = Query(process, kCommandLine);
  CloseHandle(process);
  if (buffer.empty()) return Null(env);
  const auto* text = reinterpret_cast<const UNICODE_STRING*>(buffer.data());
  napi_value out;
  if (napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(text->Buffer), text->Length / sizeof(wchar_t), &out) != napi_ok) return Null(env);
  return out;
}

napi_value End(napi_env env, napi_callback_info info) {
  HANDLE job = nullptr;
  if (!Arguments(env, info, &job, nullptr)) return Null(env);
  std::vector<DWORD> members = Members(job);
  std::unordered_set<DWORD> stay = Staying(members, Pids(env, info, 1), Pids(env, info, 2));
  DWORD ended = 0;
  if (stay.empty()) {
    // All at once, also what is just being started.
    if (!members.empty() && TerminateJobObject(job, 1)) ended = static_cast<DWORD>(members.size());
  } else {
    for (DWORD pid : members) {
      if (!stay.count(pid) && EndMember(job, pid)) ended++;
    }
  }
  napi_value out, kept;
  napi_create_object(env, &out);
  napi_create_array(env, &kept);
  uint32_t i = 0;
  for (DWORD pid : stay) napi_set_element(env, kept, i++, Number(env, pid));
  napi_set_named_property(env, out, "ended", Number(env, ended));
  napi_set_named_property(env, out, "kept", kept);
  return out;
}

napi_value Leave(napi_env env, napi_callback_info info) {
  napi_value out;
  napi_get_boolean(env, false, &out);
  size_t argc = 1;
  napi_value argv[1];
  uint32_t count = 0;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1 || napi_get_array_length(env, argv[0], &count) != napi_ok) return out;
  std::vector<HANDLE> ours;
  std::unordered_set<DWORD> staying;
  for (uint32_t n = 0; n < count; n++) {
    napi_value item;
    void* data = nullptr;
    if (napi_get_element(env, argv[0], n, &item) != napi_ok || napi_get_value_external(env, item, &data) != napi_ok || !data) continue;
    ours.push_back(static_cast<HANDLE>(data));
    for (DWORD pid : Members(ours.back())) staying.insert(pid);
  }
  if (staying.empty()) return out;
  bool left = false;
  for (HANDLE job : OtherJobs(ours)) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {};
    if (!QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits), nullptr)) continue;
    if (!(limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)) continue;
    // Chromium has jobs of its own for its processes. The one that matters holds something of a session.
    const std::vector<DWORD> members = Members(job);
    bool holds = false;
    for (DWORD pid : members) holds = holds || staying.count(pid);
    if (!holds) continue;
    // Node puts the app itself in there as well.
    for (DWORD pid : members) if (pid != GetCurrentProcessId() && !staying.count(pid)) EndMember(job, pid);
    limits.BasicLimitInformation.LimitFlags &= ~static_cast<DWORD>(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE);
    if (SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) left = true;
  }
  napi_get_boolean(env, left, &out);
  return out;
}

napi_value Init(napi_env env, napi_value exports) {
  const napi_property_descriptor functions[] = {
    {"open", nullptr, Open, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"members", nullptr, MembersOf, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"attached", nullptr, Attached, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"commandLine", nullptr, CommandLine, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"leave", nullptr, Leave, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"end", nullptr, End, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
  };
  napi_define_properties(env, exports, sizeof(functions) / sizeof(functions[0]), functions);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
