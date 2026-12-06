export default {
  id: "kilocode",
  priority: 70,
  alias: "kc",
  uiAlias: "kc",
  display: {
    name: "Kilo Code",
    icon: "code",
    color: "#FF6B35",
    textIcon: "KC",
    website: "https://kilocode.ai",
    notice: {
      signupUrl: "https://kilocode.ai",
    },
  },
  category: "oauth",
  hasFree: true,
  transport: {
    baseUrl: "https://api.kilo.ai/api/openrouter/chat/completions",
    headers: {},
    auth: {
      combined: true,
      header: "Authorization",
      scheme: "bearer",
      hooks: [
        "kilocodeOrg",
      ],
    },
  },
  models: [
    { id: "kilo-auto/free", name: "Auto Free", contextLength: 256000, maxOutputTokens: 32768, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true, description: "Default free auto router model on Kilo." },
    { id: "openrouter/free", name: "OpenRouter Free Models Router", contextLength: 200000, maxOutputTokens: 0, isFree: true, serviceTier: "free-router", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true, supportsVision: true },
    { id: "reflection/beam-contributor", name: "Reflection: Beam 1.0 Contributor", contextLength: 1048576, maxOutputTokens: 131072, isFree: true, serviceTier: "free-contributor", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true, supportsVision: false, supportsAudio: false },
    { id: "recursive/flint-v1.1:free", name: "Recursive: Flint 1.1 (free)", contextLength: 262144, maxOutputTokens: 235929, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true },
    { id: "stealth/tinsel-alpha", name: "Tinsel Alpha", contextLength: 1048576, maxOutputTokens: 943718, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true, supportsVision: true, supportsAudio: true },
    { id: "scaledown/toolcall:free", name: "ScaleDown: Toolcall (free)", contextLength: 1000000, maxOutputTokens: 900000, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: false, supportsVision: false, supportsAudio: false },
    { id: "stealth/glyph-cluster", name: "Glyph Cluster", contextLength: 256000, maxOutputTokens: 256000, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true },
    { id: "liquid/lfm-3-1.7b:free", name: "LiquidAI: LFM3-1.7B (free)", contextLength: 262144, maxOutputTokens: 8192, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true },
    { id: "particle-ai/particle-1:free", name: "Particle AI: Particle-1 (free)", contextLength: 1048576, maxOutputTokens: 943718, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true, supportsVision: true },
    { id: "nvidia/nemotron-3-ultra-550b-a55b:free", name: "NVIDIA: Nemotron 3 Ultra (free)", contextLength: 1000000, maxOutputTokens: 65536, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true },
    { id: "nvidia/nemotron-3.5-lightning:free", name: "NVIDIA: Nemotron 3.5 Lightning (free)", contextLength: 1000000, maxOutputTokens: 65536, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true },
    { id: "baidu/ernie-5.5-flash-preview:free", name: "Baidu: ERNIE-5.5-Flash-Preview (free)", contextLength: 1024000, maxOutputTokens: 921600, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true },
    { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", name: "NVIDIA: Nemotron 3 Nano Omni (free)", contextLength: 256000, maxOutputTokens: 65536, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true, supportsVision: true, supportsAudio: true },
    { id: "nvidia/nemotron-3.5-super-vl:free", name: "NVIDIA: Nemotron 3.5 Super VL (free)", contextLength: 1000000, maxOutputTokens: 131072, isFree: true, serviceTier: "free", mayTrainOnYourPrompts: true, pricing: { prompt: "0", completion: "0" }, supportsTools: true, supportsReasoning: true, supportsVision: true },
  ],

  modelsFetcher: { url: "https://api.kilo.ai/api/gateway/models", type: "kilo-gateway" },
  passthroughModels: true,
  oauth: {
    apiBaseUrl: "https://api.kilo.ai",
    initiateUrl: "https://api.kilo.ai/api/device-auth/codes",
    pollUrlBase: "https://api.kilo.ai/api/device-auth/codes",
  },
};
