import { ThinkingLevel, type ThinkingConfig } from '@google/genai';

export type ConfiguredThinkingLevel =
  | 'MINIMAL'
  | 'LOW'
  | 'MEDIUM'
  | 'HIGH'
  | 'DEFAULT';

export interface ResolvedGeminiThinkingConfig {
  /** Normalized setting label (MINIMAL | LOW | MEDIUM | HIGH | DEFAULT) */
  level: ConfiguredThinkingLevel;
  /** Exact object passed as `config.thinkingConfig` to `liveAi.live.connect`, or undefined when omitted */
  thinkingConfig: ThinkingConfig | undefined;
  /**
   * On `gemini-4-live`, `LOW`/`MEDIUM`/`HIGH` activate background reasoning (extended thinking),
   * which requires `behavior: Behavior.NON_BLOCKING` on all FunctionDeclarations.
   * `MINIMAL` (and omitted) keep fast default dialogue mode with extended thinking OFF.
   */
  extendedThinkingEnabled: boolean;
  requiresNonBlockingTools: boolean;
  /** Human-readable description for startup and per-session server logs */
  summary: string;
}

/**
 * Resolves `GEMINI_THINKING_LEVEL` from `.env` into a safe `ThinkingConfig` for `gemini-4-live`.
 *
 * Official `gemini-4-live` behavior (`@google/genai >= 2.29.1`, `v1beta`):
 * - `MINIMAL` (also accepts `OFF` / `NONE`): Lowest thinking level; extended thinking OFF (fast dialogue mode).
 * - `LOW`: Lowest background-reasoning level (extended thinking ON; requires `Behavior.NON_BLOCKING` tools).
 * - `MEDIUM`: Balanced background reasoning (requires `Behavior.NON_BLOCKING` tools).
 * - `HIGH`: Deep background reasoning (requires `Behavior.NON_BLOCKING` tools).
 * - `DEFAULT` / `OMIT`: Omits `thinkingConfig` (SDK/server default).
 *
 * Note: `ThinkingLevel.XHIGH` and `thinkingBudget` are NOT supported on `gemini-4-live`
 * (they close the WebSocket with code 1007 INVALID_ARGUMENT), so unsupported values
 * safely fall back to `MINIMAL` with a warning log.
 */
export function resolveGeminiThinkingConfig(
  rawEnvValue?: string | null
): ResolvedGeminiThinkingConfig {
  const normalized = String(rawEnvValue ?? '')
    .trim()
    .toUpperCase();

  if (
    !normalized ||
    normalized === 'MINIMAL' ||
    normalized === 'OFF' ||
    normalized === 'NONE'
  ) {
    return {
      level: 'MINIMAL',
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.MINIMAL,
      },
      extendedThinkingEnabled: false,
      requiresNonBlockingTools: false,
      summary: 'thinkingLevel=MINIMAL (extended thinking OFF)',
    };
  }

  if (normalized === 'LOW') {
    return {
      level: 'LOW',
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.LOW,
      },
      extendedThinkingEnabled: true,
      requiresNonBlockingTools: true,
      summary: 'thinkingLevel=LOW (minimal reasoning, non-blocking tools)',
    };
  }

  if (normalized === 'MEDIUM') {
    return {
      level: 'MEDIUM',
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.MEDIUM,
      },
      extendedThinkingEnabled: true,
      requiresNonBlockingTools: true,
      summary: 'thinkingLevel=MEDIUM (background reasoning, non-blocking tools)',
    };
  }

  if (normalized === 'HIGH') {
    return {
      level: 'HIGH',
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.HIGH,
      },
      extendedThinkingEnabled: true,
      requiresNonBlockingTools: true,
      summary: 'thinkingLevel=HIGH (deep reasoning, non-blocking tools)',
    };
  }

  if (normalized === 'DEFAULT' || normalized === 'OMIT') {
    return {
      level: 'DEFAULT',
      thinkingConfig: undefined,
      extendedThinkingEnabled: false,
      requiresNonBlockingTools: false,
      summary: 'thinkingConfig=omitted (model default)',
    };
  }

  console.warn(
    `[ClinicVoice] Unsupported GEMINI_THINKING_LEVEL="${rawEnvValue}" for gemini-4-live; falling back to MINIMAL (extended thinking OFF). Supported: MINIMAL, LOW, MEDIUM, HIGH.`
  );
  return {
    level: 'MINIMAL',
    thinkingConfig: {
      thinkingLevel: ThinkingLevel.MINIMAL,
    },
    extendedThinkingEnabled: false,
    requiresNonBlockingTools: false,
    summary: 'thinkingLevel=MINIMAL (fallback; extended thinking OFF)',
  };
}
