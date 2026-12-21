/**
 * Public entry for the AAP KR1.8 remote-stream adapter sample.
 *
 * See docs/okr/remote-adapter-baseline.md for the interface, coordinate mapping contract,
 * permission/reconnect rules, manual-takeover rules and residual gaps.
 */

export {
  CoordinateMappingError,
  ROTATIONS,
  createSurfaceTransform,
  describeTransform,
  deviceToViewport,
  viewportToDevice,
} from './coordinate-mapping.mjs';

export {
  CALCULATOR_KEY_ROWS,
  REMOTE_ADAPTER_VERSION,
  createCalculatorLayout,
  createSyntheticRemoteAdapter,
} from './synthetic-remote.mjs';

export {
  createCombinedSdkDriver,
  createRemoteSdkDriver,
  createUnifiedRemoteSdk,
} from './sdk-driver.mjs';

export {
  DUAL_ANDROID_SESSION_ID,
  DUAL_BASE_REDLINE_KEYS,
  DUAL_CALCULATOR_SELECTORS,
  DUAL_EXTRA_REDLINE_KEYS,
  DUAL_INSTANCE_GAPS,
  DUAL_INSTANCE_VERSION,
  DUAL_WINDOWS_SESSION_ID,
  createDualAndroidSpec,
  createDualInstanceAdapters,
  createDualWindowsSpec,
  createParallelDualRemoteInstances,
  runDualInstanceSample,
} from './dual-instance.mjs';
