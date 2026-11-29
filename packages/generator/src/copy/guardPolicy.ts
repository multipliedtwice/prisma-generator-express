export type GuardResolutionOrder = 'after-hooks' | 'before-hooks'

export type GuardPolicy = {
  requireGuardShape: boolean
  validateGuardShapes: boolean
  requireDefaultVariantOptIn: boolean
  enableUpdateEach: boolean
  guardResolutionOrder: GuardResolutionOrder
  allowE2EGuardBypass: boolean
  validateResolvedShapes: boolean
}

/**
 * PRE-1.64.2 BEHAVIOUR, exactly. Changing any value here changes what an
 * unconfigured consumer gets on upgrade, which is the thing that must not happen.
 */
export const UPSTREAM_GUARD_DEFAULTS: Readonly<GuardPolicy> = Object.freeze({
  requireGuardShape: false,
  validateGuardShapes: false,
  requireDefaultVariantOptIn: false,
  enableUpdateEach: true,
  guardResolutionOrder: 'after-hooks',
  allowE2EGuardBypass: true,
  validateResolvedShapes: false,
})

/**
 * Every control at its most restrictive — a SHORTCUT, not a mode.
 *
 * Spread it, edit what you disagree with, and store the result. There is
 * deliberately no `preset: 'hardened'` option: a stored preset name would mean a
 * future version of this package could silently change what a consumer's
 * configuration does, which is the same class of mistake as 1.64.2 itself.
 */
export const HARDENED_GUARD_PROFILE: Readonly<GuardPolicy> = Object.freeze({
  requireGuardShape: true,
  validateGuardShapes: true,
  requireDefaultVariantOptIn: true,
  enableUpdateEach: false,
  guardResolutionOrder: 'before-hooks',
  allowE2EGuardBypass: false,
  validateResolvedShapes: true,
})

/** Fill in the defaults. Absent means upstream, never an opinion. */
export function resolveGuardPolicy(
  config: Partial<GuardPolicy> | undefined,
): GuardPolicy {
  return {
    requireGuardShape:
      config?.requireGuardShape ?? UPSTREAM_GUARD_DEFAULTS.requireGuardShape,
    validateGuardShapes:
      config?.validateGuardShapes ??
      UPSTREAM_GUARD_DEFAULTS.validateGuardShapes,
    requireDefaultVariantOptIn:
      config?.requireDefaultVariantOptIn ??
      UPSTREAM_GUARD_DEFAULTS.requireDefaultVariantOptIn,
    enableUpdateEach:
      config?.enableUpdateEach ?? UPSTREAM_GUARD_DEFAULTS.enableUpdateEach,
    guardResolutionOrder:
      config?.guardResolutionOrder ??
      UPSTREAM_GUARD_DEFAULTS.guardResolutionOrder,
    allowE2EGuardBypass:
      config?.allowE2EGuardBypass ??
      UPSTREAM_GUARD_DEFAULTS.allowE2EGuardBypass,
    validateResolvedShapes:
      config?.validateResolvedShapes ??
      UPSTREAM_GUARD_DEFAULTS.validateResolvedShapes,
  }
}

