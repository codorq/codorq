// Recognize exact CLI and picker spellings. Keep the observed effort separate
// and leave unknown releases and unsupported effort suffixes alone.
const MODEL_PROFILES = [
  { canonical: 'gemini-4-argon', pattern: /^(?:gemini-4-argon(?:-(low|medium|high))?|gemini 4 argon(?:\s*\((low|medium|high)\))?)$/i },
  { canonical: 'gemini-4-hydrogen', pattern: /^(?:gemini-4-hydrogen(?:-(low|medium|high|xhigh))?|gemini 4 hydrogen(?:\s*\((low|medium|high|xhigh|extra|extra high)\))?)$/i },
  { canonical: 'gemini-4-neon', pattern: /^(?:gemini-4-neon(?:-(low|medium|high|xhigh))?|gemini 4 neon(?:\s*\((low|medium|high|xhigh|extra|extra high)\))?)$/i },
  { canonical: 'gemini-4-carbon', pattern: /^(?:gemini-4-carbon(?:-(low|medium|high))?|gemini 4 carbon(?:\s*\((low|medium|high)\))?)$/i },
  { canonical: 'Gemini 3.8 Flash (Medium)', pattern: /^(?:gemini-3\.8-flash(?:-(low|medium|high))?|gemini 3\.8 flash(?:\s*\((low|medium|high)\))?)$/i },
  { canonical: 'claude-opus-5-5', pattern: /^(?:claude-opus-5-5(?:-(low|medium|high|max))?|claude opus 5\.5(?:\s*\((?:(low|medium|high|max)|thinking)\))?)$/i },
  { canonical: 'claude-sonnet-5-5', pattern: /^(?:claude-sonnet-5-5(?:-(low|medium|high|max))?|claude sonnet 5\.5(?:\s*\((?:(low|medium|high|max)|thinking)\))?)$/i },
  { canonical: 'GPT-OSS 120B (Medium)', pattern: /^(?:gpt-oss-120b(?:-(medium))?|gpt-oss 120b(?:\s*\((medium)\))?)$/i },
  { canonical: 'orchestrator', pattern: /^orchestrator$/i },
  { canonical: 'gemini-pro-orchestrator-neon', pattern: /^(?:gemini-pro-orchestrator-neon|orchestrator\s*\(neon\))$/i },
  { canonical: 'gemini-pro-orchestrator', pattern: /^(?:gemini-pro-orchestrator|orchestrator\s*\(carbon\))$/i },
  { canonical: 'gemini-pro-orchestrator-argon', pattern: /^(?:gemini-pro-orchestrator-(?:argon|g1-pro)|orchestrator\s*\(argon\))$/i }
]

export function resolveAntigravityProfile(value) {
  if (typeof value !== 'string') return { model: null, effortLevel: null }
  const model = value.trim()
  if (!model) return { model: null, effortLevel: null }
  for (const { pattern, canonical } of MODEL_PROFILES) {
    const match = pattern.exec(model)
    if (!match) continue
    const effort = (match[1] || match[2])?.toLowerCase()
    return { model: canonical, effortLevel: effort === 'extra' || effort === 'extra high' ? 'xhigh' : effort ?? null }
  }
  return { model, effortLevel: null }
}

export function canonicalizeAntigravityModel(value) {
  return resolveAntigravityProfile(value).model
}
