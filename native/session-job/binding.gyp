{
  "targets": [
    {
      "target_name": "session_job",
      "conditions": [
        ["OS=='win'", {
          "sources": ["session_job.cc"],
          "defines": ["NAPI_VERSION=8", "UNICODE", "_UNICODE", "WIN32_LEAN_AND_MEAN", "NOMINMAX"],
          "libraries": ["user32.lib", "dwmapi.lib"],
          "msvs_settings": {
            "VCCLCompilerTool": { "WarningLevel": 4, "WarnAsError": "true", "AdditionalOptions": ["/guard:cf", "/sdl"] },
            "VCLinkerTool": { "AdditionalOptions": ["/DYNAMICBASE", "/guard:cf"] }
          }
        }, { "type": "none" }]
      ]
    }
  ]
}
