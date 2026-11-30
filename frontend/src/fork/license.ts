// src/fork/license.ts
//
// FORK: some upstream pages gate on the Enterprise *edition*
// (`useLicense().isEnterprise`) rather than on a feature id, so the fork
// switch alone never reaches them. Their hook wraps the license value through
// forkEnterprise(): `isEnterprise` becomes true when the edition is Enterprise
// OR the page's feature is granted (by a license or by this fork).
//
// Neutral module: used by client components, no React import needed.

export interface EditionLicenseLike {
  isEnterprise: boolean
  hasFeature?: (featureId: string) => boolean
}

export function forkEnterprise<T extends EditionLicenseLike>(license: T, featureId: string): T {
  // Tolerates a partial license value (upstream tests mock useLicense loosely).
  if (license.isEnterprise || typeof license.hasFeature !== "function" || !license.hasFeature(featureId)) return license
  return { ...license, isEnterprise: true }
}
