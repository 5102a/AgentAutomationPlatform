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
