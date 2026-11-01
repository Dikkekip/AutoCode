// Service-only governance inputs; never construct these from model tool arguments.
export {
  governanceDigest as nativeGovernanceDigest,
  type HumanDecision as NativeHumanAuthority,
  requireIndependentHuman as requireNativeHuman
} from "@autocode/governance-runtime"
