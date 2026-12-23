(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/worktree-path'));
  } else {
    // The renderer has no require: `../shared/worktree-path.js` is a classic <script> loaded before this
    // one, and its top-level function lands on the global object — so the global object IS the module.
    Object.assign(root, factory(root));
  }
})(typeof window !== 'undefined' ? window : globalThis, function (worktreePath) {
  const { worktreeLabelOf } = worktreePath;
  const METRIC_THRESHOLDS = {
    userMessageCount: { amber: 21, red: 30 },
    cacheReadTokens: { amber: 14_000_000, red: 20_000_000 },
    activeMinutes: { amber: 168, red: 240 },
    messageCount: { amber: 210, red: 300 },
  };
  const ACTIVITY_AGE_THRESHOLDS_MS = {
    amber: 30 * 60 * 1000,
    red: 2 * 60 * 60 * 1000,
  };

  function numberValue(value) {
    const number = Number(value || 0);
    return Number.isFinite(number) ? number : 0;
  }

  function formatCompact(value) {
    const number = numberValue(value);
    if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(number >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
    if (number >= 1_000) return `${(number / 1_000).toFixed(number >= 10_000 ? 0 : 1).replace(/\.0$/, '')}K`;
    return String(Math.round(number));
  }

  function formatDuration(minutes) {
    const value = numberValue(minutes);
    if (value >= 60) {
      const hours = value / 60;
      return `${Number.isInteger(hours) ? hours : hours.toFixed(1).replace(/\.0$/, '')}h`;
    }
    return value ? `${Math.round(value)}m` : '';
  }

  // The card's "Worktree <name>" line. It asked a forward-slash, one-layout copy of the pairing pattern
  // until #582, so a session in a worktree was never labelled on Windows and never in the other two
  // layouts on any platform.
  // `worktreeLabelOf` since #586: a nested worktree hangs from the project beside its own parent, so the
  // leaf name alone leaves two checkouts called `hotfix-1` under different agents reading identically —
  // and it would name this session's checkout differently from the sidebar row it sits in.
  function getWorktreeLabel(session = {}) {
    const label = worktreeLabelOf(session.projectPath);
    return label ? `Worktree ${label}` : '';
  }

  // How full the context window was on the last turn, as its own label (#620): "62 % context". Empty when
  // the backend could not measure it — the payload then carries no `contextFill`, and a guessed number is
  // exactly what this feature exists to remove.
  // A fill from before a compaction says so in the text itself (#698): a tooltip alone is found by nobody.
  function contextFillLabel(session = {}) {
    const fill = session.contextFill;
    if (!fill || !(numberValue(fill.windowTokens) > 0)) return '';
    const label = `${Math.round(numberValue(fill.percent))} % context`;
    return fill.compacted ? `${label} before compaction` : label;
  }

  // What the text leaves out, for the row's tooltip: that the fill is from before a compaction, and where the CLI will
  // compact next (#957) where that is known. Empty otherwise.
  function contextFillNote(session = {}) {
    const fill = session.contextFill;
    if (!fill || !(numberValue(fill.windowTokens) > 0)) return '';
    const at = numberValue(fill.compactAtTokens);
    return [
      fill.compacted ? 'The session was compacted after its last turn. The fill shown is from before that and updates with the next reply.' : '',
      at > 0 ? `The CLI compacts at about ${formatCompact(at)} tokens, ${Math.round((at / numberValue(fill.windowTokens)) * 100)} % of the window.` : '',
    ].filter(Boolean).join('\n');
  }

  // `showContextFill` is the global setting (default on), passed in by the caller: this file reads no
  // settings of its own. The fill goes right before the active time, where the owner asked for it.
  function getSessionMetricLabels(session = {}, { showContextFill = false } = {}) {
    const parts = [];
    if (numberValue(session.userMessageCount)) parts.push(`${formatCompact(session.userMessageCount)} turns`);
    if (numberValue(session.cacheReadTokens)) parts.push(`${formatCompact(session.cacheReadTokens)} cache`);
    const fill = showContextFill ? contextFillLabel(session) : '';
    if (fill) parts.push(fill);
    const duration = formatDuration(session.activeMinutes);
    if (duration) parts.push(`${duration} active`);
    return parts;
  }

  function getQuietDetailParts({ timeLabel, session = {}, includeMetrics = false, showContextFill = false } = {}) {
    const parts = [];
    if (timeLabel) parts.push(String(timeLabel));
    if (numberValue(session.messageCount)) parts.push(`${formatCompact(session.messageCount)} msgs`);
    if (includeMetrics) parts.push(...getSessionMetricLabels(session, { showContextFill }));
    return parts;
  }

  function getMetricTrafficLevel(metric, value) {
    const thresholds = METRIC_THRESHOLDS[metric];
    if (!thresholds) return 'green';
    const number = numberValue(value);
    if (number >= thresholds.red) return 'red';
    if (number >= thresholds.amber) return 'amber';
    return 'green';
  }

  function getActivityTrafficLevel(activityTime, now = new Date()) {
    const time = activityTime instanceof Date ? activityTime.getTime() : new Date(activityTime).getTime();
    const nowTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
    if (!Number.isFinite(time) || !Number.isFinite(nowTime)) return 'green';
    const ageMs = Math.max(0, nowTime - time);
    if (ageMs >= ACTIVITY_AGE_THRESHOLDS_MS.red) return 'red';
    if (ageMs >= ACTIVITY_AGE_THRESHOLDS_MS.amber) return 'amber';
    return 'green';
  }

  return {
    getWorktreeLabel,
    contextFillLabel,
    contextFillNote,
    getSessionMetricLabels,
    getQuietDetailParts,
    getMetricTrafficLevel,
    getActivityTrafficLevel,
  };
});
