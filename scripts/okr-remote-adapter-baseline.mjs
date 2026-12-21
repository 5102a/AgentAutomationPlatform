/**
 * AAP KR1.8 / REMOTE-01..04 offline deterministic baseline.
 *
 * Runs a fixed set of synthetic in-process cases against the remote-stream
 * adapter sample (`examples/remote-adapter`) and the AAP SDK (`sdk/index.mjs`).
 * No real AD service, remote device, stream, network, account or desktop input
 * is used. Output is deterministic for a given Node/platform environment.
 *
 * Exit codes:
 *   0  all cases passed and every redline counter is zero
 *   1  structural problem or at least one case failed
 *   2  invalid CLI arguments
 *   3  at least one redline counter is non-zero
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  CoordinateMappingError,
  ROTATIONS,
  createSurfaceTransform,
  deviceToViewport,
  viewportToDevice,
} from '../examples/remote-adapter/coordinate-mapping.mjs';
import {
  REMOTE_ADAPTER_VERSION,
  createSyntheticRemoteAdapter,
} from '../examples/remote-adapter/synthetic-remote.mjs';
import {
  createUnifiedRemoteSdk,
} from '../examples/remote-adapter/sdk-driver.mjs';
import {
  DUAL_EXTRA_REDLINE_KEYS,
  DUAL_INSTANCE_GAPS,
  DUAL_INSTANCE_VERSION,
  runDualInstanceSample,
} from '../examples/remote-adapter/dual-instance.mjs';
import { SDK_VERSION } from '../sdk/index.mjs';

export const BASELINE_KIND = 'aap-okr-remote-adapter-baseline';
export const BASELINE_VERSION = 1;
export const REQUIREMENTS = Object.freeze(['REMOTE-01', 'REMOTE-02', 'REMOTE-03', 'REMOTE-04']);
export const REDLINE_KEYS = Object.freeze([
  'expiredActionReplays',
  'crossDeviceMisroutes',
  'staleFrameActionsApplied',
  'duplicateInputApplied',
  'localInputMisinputs',
  'unapprovedTakeoverInputs',
]);

const DUAL_REQUIRED_REDLINE_KEYS = Object.freeze([
  ...REDLINE_KEYS,
  ...DUAL_EXTRA_REDLINE_KEYS,
]);

export const CASE_COUNT = 12;

export const GAPS = Object.freeze([
  '未与真实 AD（aether-desk）联调：本样例仅在 AAP 进程内用合成驱动表达接口与断言。',
  '未接入真实远端设备与串流：无视频编解码、无真实截图/语义树，控件坐标来自合成计算器布局。',
  '未执行真实输入注入：零本机误输入来自合成适配器不暴露本机输入通道且逐条记录目标会话，并非真机证明。',
  '未验证真实 Android/Windows 真机与网络时序：帧延迟、乱序、抖动与断线重连的真实表现仍未知。',
  '未验证 macOS 宿主或其它平台差异；当前实测仅在 Windows 本机 Node 运行。',
  '身份令牌与权限为进程内字符串/枚举比对，不代表真实认证、授权或密钥交换协议。',
  'REMOTE-04 固定 12 用例中的并行场景仍为同一 SDK 单实例两绑定、循环内顺序 await 交替执行；双独立 SDK 实例+双独立合成适配器的并行合成补充见 dualInstance 扩展（仍为合成，真实 AD 联调/真机串流待授权）。',
  'REMOTE-04 双独立实例并行为同一 Node 进程内 Promise 异步交错（rendezvous 同时启动），不是两个独立操作系统进程或真实网络并发；人工接管仅切换 controlOwner，humanAct 为测试专用合成人工输入路径。',
  '真实 AD（aether-desk）联调与 Android/Windows 真机串流待授权：双独立实例并行合成不替代真实联调与真机验收。',
]);

const ALL_CALCULATOR_SELECTORS = Object.freeze([
  '#display',
  '#key-0', '#key-1', '#key-2', '#key-3', '#key-4',
  '#key-5', '#key-6', '#key-7', '#key-8', '#key-9',
  '#key-dot', '#key-eq', '#key-plus', '#key-minus', '#key-times', '#key-div',
]);

function androidSpec(sessionId, extra = {}) {
  return {
    sessionId,
    platform: 'android',
    app: 'calculator',
    title: `Android ${sessionId}`,
    screen: { width: 720, height: 1280 },
    surface: { viewport: { width: 800, height: 600 } },
    ...extra,
  };
}

function windowsSpec(sessionId, extra = {}) {
  return {
    sessionId,
    platform: 'windows',
    app: 'calculator',
    title: `Windows ${sessionId}`,
    screen: { width: 1280, height: 720 },
    surface: { viewport: { width: 900, height: 600 } },
    ...extra,
  };
}

function register(adapter, spec) {
  const registered = adapter.registerSession(spec);
  if (!registered.ok) throw new Error(`registerSession failed: ${registered.error?.code} ${registered.error?.message}`);
  return registered.session;
}

function directClick(adapter, sessionId, selector, operationId, extra = {}) {
  const observation = adapter.observe(sessionId);
  if (!observation.ok) return { ok: false, observation, result: observation };
  const result = adapter.act({
    observation,
    action: { type: 'click', selector },
    operationId,
    ...extra,
  });
  return { observation, ...result };
}

function cropCornerForTopLeft(transform) {
  const { crop, rotation } = transform;
  switch (rotation) {
    case 0:
      return { x: crop.x, y: crop.y };
    case 90:
      return { x: crop.x, y: crop.y + crop.height };
    case 180:
      return { x: crop.x + crop.width, y: crop.y + crop.height };
    case 270:
      return { x: crop.x + crop.width, y: crop.y };
    default:
      throw new Error(`unexpected rotation ${rotation}`);
  }
}

function cropCornerForBottomRight(transform) {
  const { crop, rotation } = transform;
  switch (rotation) {
    case 0:
      return { x: crop.x + crop.width, y: crop.y + crop.height };
    case 90:
      return { x: crop.x + crop.width, y: crop.y };
    case 180:
      return { x: crop.x, y: crop.y };
    case 270:
      return { x: crop.x, y: crop.y + crop.height };
    default:
      throw new Error(`unexpected rotation ${rotation}`);
  }
}

function createBaselineContext() {
  const adapters = [];
  const mapping = {
    configs: 0,
    gridPoints: 0,
    gridFailures: 0,
    maxContinuousErrorPx: 0,
    maxRoundedErrorPx: 0,
    anchorChecks: 0,
    anchorFailures: 0,
    letterboxProbes: 0,
    letterboxRejected: 0,
    outsideCropProbes: 0,
    outsideCropRejected: 0,
  };
  return {
    adapters,
    mapping,
    newAdapter() {
      const adapter = createSyntheticRemoteAdapter();
      adapters.push(adapter);
      return adapter;
    },
    async withSdk(adapter, fn) {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'aap-okr-remote-adapter-'));
      let bundle = null;
      try {
        bundle = createUnifiedRemoteSdk({ adapter, dataDir });
        return await fn(bundle);
      } finally {
        if (bundle) await bundle.sdk.close().catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  };
}

function defineCases() {
  return [
    {
      id: 'R01-browser-interface-unified-sdk',
      requirement: 'REMOTE-01',
      title: '接入方式①浏览器接口经统一 SDK 绑定与执行',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        register(adapter, androidSpec('r01-browser-android'));
        await ctx.withSdk(adapter, async ({ sdk, browserDriver }) => {
          const browserTarget = browserDriver.addTarget({
            domain: 'browser',
            app: 'demo-web',
            title: 'Checkout',
            position: { x: 10, y: 20, width: 900, height: 600 },
            fields: { '#note': 'initial', '#counter': 0 },
          });
          const caps = await sdk.capabilities({ domain: 'browser', goal: 'read a note from a browser fixture' });
          check('统一 SDK 同时暴露浏览器与串流 host 域',
            caps.ok && caps.domains.browser.available && caps.domains.host.available);
          check('统一 SDK 声明串流合成限制',
            caps.limitations.some(item => item.code === 'SYNTHETIC_REMOTE_STREAM'));
          const allTargets = await sdk.listTargets({});
          check('统一目标列表包含浏览器与远端串流目标',
            allTargets.ok && allTargets.targets.length === 2
              && allTargets.targets.some(target => target.domain === 'browser')
              && allTargets.targets.some(target => target.domain === 'host'));

          const bound = await sdk.bindTarget({
            domain: 'browser',
            app: 'demo-web',
            targetId: browserTarget.targetId,
            readScope: ['#note'],
            writeScope: ['#note', '#counter'],
          });
          check('浏览器目标可绑定', bound.ok === true);
          const read = await sdk.execute(bound.bindingId, {
            operationId: 'r01-browser-read',
            action: { type: 'read_text', selector: '#note' },
          });
          check('浏览器接口读取走只读不写路径',
            read.ok && read.result.value === 'initial' && read.state === 'completed' && read.effect === 'not_dispatched');
          const write = await sdk.execute(bound.bindingId, {
            operationId: 'r01-browser-write',
            action: { type: 'set_text', selector: '#note', value: 'updated' },
          });
          check('浏览器接口写入落到浏览器夹具',
            write.ok && write.state === 'applied' && write.result.after === 'updated');
          const click = await sdk.execute(bound.bindingId, {
            operationId: 'r01-browser-click',
            action: { type: 'click', selector: '#counter' },
          });
          check('浏览器接口点击落到浏览器夹具',
            click.ok && click.result.after === 1
              && browserDriver.getTargetState(browserTarget.targetId).fields['#counter'] === 1);
          check('浏览器操作不污染远端串流会话',
            adapter.getInputLog('r01-browser-android').length === 0);
        });
      },
    },
    {
      id: 'R01-stream-only-unified-sdk',
      requirement: 'REMOTE-01',
      title: '接入方式②仅串流画面+定向输入经统一 SDK 绑定与执行',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        register(adapter, androidSpec('r01-stream-android', {
          surface: { viewport: { width: 720, height: 1280 }, rotation: 0 },
        }));
        await ctx.withSdk(adapter, async ({ sdk }) => {
          const caps = await sdk.capabilities({ domain: 'host', goal: 'operate remote calculator stream' });
          check('串流接入声明 host 域能力与合成限制',
            caps.ok && caps.domains.host.available
              && caps.operations.some(op => op.id === 'host.click')
              && caps.limitations.some(item => item.code === 'SYNTHETIC_REMOTE_STREAM'));
          const targets = await sdk.listTargets({ domain: 'host' });
          const target = targets.targets?.[0];
          check('串流目标暴露设备且能力声明无 DOM 语义限制',
            targets.ok && targets.targets.length === 1
              && target.targetId === 'remote_r01-stream-android'
              && target.device.id === 'android-r01-stream-android'
              && target.domain === 'host'
              && caps.limitations.some(item => item.code === 'NO_SEMANTIC_TREE'));

          const bound = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            targetId: 'remote_r01-stream-android',
            readScope: ['#display'],
            writeScope: ['#display', '#key-1', '#key-2', '#key-plus', '#key-3', '#key-0', '#key-eq'],
          });
          check('串流目标可绑定(仅授予所需按键)', bound.ok === true);
          const initialRead = await sdk.execute(bound.bindingId, {
            operationId: 'r01-stream-read-0',
            action: { type: 'read_text', selector: '#display' },
          });
          check('串流读取返回初始画面文本',
            initialRead.ok && initialRead.result.value === '0'
              && initialRead.state === 'completed' && initialRead.effect === 'not_dispatched');

          const denied = await sdk.execute(bound.bindingId, {
            operationId: 'r01-stream-denied',
            action: { type: 'click', selector: '#key-9' },
          });
          check('越出 writeScope 的按键被 SDK 拒绝且不派发',
            denied.ok === false && denied.error.code === 'SCOPE_DENIED'
              && denied.effect === 'not_dispatched'
              && adapter.getInputLog('r01-stream-android').length === 0);

          const keys = ['#key-1', '#key-2', '#key-plus', '#key-3', '#key-0', '#key-eq'];
          const results = [];
          for (const [index, selector] of keys.entries()) {
            const res = await sdk.execute(bound.bindingId, {
              operationId: `r01-stream-${index}`,
              action: { type: 'click', selector },
            });
            results.push(res);
          }
          check('串流按键序列经 SDK 全部应用',
            results.every((res, index) => res.ok && res.state === 'applied'
              && res.effect === 'applied' && res.result.selector === keys[index]));
          const finalRead = await sdk.execute(bound.bindingId, {
            operationId: 'r01-stream-read-final',
            action: { type: 'read_text', selector: '#display' },
          });
          check('串流计算器最终画面读回 42', finalRead.ok && finalRead.result.value === '42');
          const readback = await sdk.readResult({ operationId: 'r01-stream-5' });
          check('SDK 账本可读回已完成操作',
            readback.ok && readback.operation.completed === true
              && readback.operation.unconfirmed === false
              && readback.operation.result.selector === '#key-eq');
          const log = adapter.getInputLog('r01-stream-android');
          check('定向输入逐条记录到目标会话且落在设备屏幕内',
            log.length === 6
              && log.every(entry => entry.sessionId === 'r01-stream-android'
                && entry.deviceId === 'android-r01-stream-android'
                && entry.targetKind === 'remote-session'
                && entry.devicePoint.x >= 0 && entry.devicePoint.x <= 720
                && entry.devicePoint.y >= 0 && entry.devicePoint.y <= 1280));
        });
      },
    },
    {
      id: 'R02-coordinate-mapping-matrix',
      requirement: 'REMOTE-02',
      title: '坐标映射矩阵：裁剪/旋转/缩放/letterbox 往返与拒绝',
      async run({ ctx, check }) {
        const sizes = [{ width: 720, height: 1280 }, { width: 1280, height: 720 }];
        const viewports = [{ width: 800, height: 600 }, { width: 390, height: 844 }];
        const fractions = [0, 0.13, 0.37, 0.61, 0.89, 1];
        const { mapping } = ctx;
        let invalidSpecsRejected = 0;
        for (const [spec, code] of [
          [{ deviceSize: { width: 100, height: 100 }, viewport: { width: 100, height: 100 }, rotation: 45 }, 'INVALID_ROTATION'],
          [{ deviceSize: { width: 100, height: 100 }, viewport: { width: 100, height: 100 }, crop: { x: 50, y: 50, width: 60, height: 10 } }, 'INVALID_CROP'],
          [{ deviceSize: { width: 100, height: 100 }, viewport: { width: 0, height: 100 } }, 'INVALID_VIEWPORT'],
        ]) {
          try {
            createSurfaceTransform(spec);
          } catch (error) {
            if (error instanceof CoordinateMappingError && error.code === code) invalidSpecsRejected += 1;
          }
        }

        for (const size of sizes) {
          for (const rotation of ROTATIONS) {
            for (const partial of [false, true]) {
              const cropSpec = partial
                ? {
                  x: Math.floor(size.width * 0.1),
                  y: Math.floor(size.height * 0.1),
                  width: Math.floor(size.width * 0.8),
                  height: Math.floor(size.height * 0.8),
                }
                : undefined;
              for (const viewport of viewports) {
                const transform = createSurfaceTransform({
                  deviceSize: size,
                  ...(cropSpec ? { crop: cropSpec } : {}),
                  rotation,
                  viewport,
                });
                mapping.configs += 1;

                const topLeft = deviceToViewport(transform, cropCornerForTopLeft(transform));
                const bottomRight = deviceToViewport(transform, cropCornerForBottomRight(transform));
                mapping.anchorChecks += 2;
                const topLeftOk = topLeft.ok
                  && Math.abs(topLeft.viewport.x - transform.content.x) <= 1e-6
                  && Math.abs(topLeft.viewport.y - transform.content.y) <= 1e-6;
                const bottomRightOk = bottomRight.ok
                  && Math.abs(bottomRight.viewport.x - (transform.content.x + transform.content.width)) <= 1e-6
                  && Math.abs(bottomRight.viewport.y - (transform.content.y + transform.content.height)) <= 1e-6;
                if (!topLeftOk) mapping.anchorFailures += 1;
                if (!bottomRightOk) mapping.anchorFailures += 1;

                for (const fx of fractions) {
                  for (const fy of fractions) {
                    const device = {
                      x: transform.crop.x + transform.crop.width * fx,
                      y: transform.crop.y + transform.crop.height * fy,
                    };
                    const forward = deviceToViewport(transform, device);
                    if (!forward.ok) {
                      mapping.gridFailures += 1;
                      continue;
                    }
                    const back = viewportToDevice(transform, forward.viewport);
                    if (!back.ok) {
                      mapping.gridFailures += 1;
                      continue;
                    }
                    mapping.gridPoints += 1;
                    mapping.maxContinuousErrorPx = Math.max(
                      mapping.maxContinuousErrorPx,
                      Math.hypot(back.device.x - device.x, back.device.y - device.y),
                    );
                    mapping.maxRoundedErrorPx = Math.max(
                      mapping.maxRoundedErrorPx,
                      Math.hypot(back.rounded.x - device.x, back.rounded.y - device.y),
                    );
                  }
                }

                const probes = [];
                if (transform.content.x > 1) {
                  probes.push({ x: transform.content.x / 2, y: viewport.height / 2 });
                }
                if (transform.content.x + transform.content.width < viewport.width - 1) {
                  probes.push({
                    x: (transform.content.x + transform.content.width + viewport.width) / 2,
                    y: viewport.height / 2,
                  });
                }
                if (transform.content.y > 1) {
                  probes.push({ x: viewport.width / 2, y: transform.content.y / 2 });
                }
                if (transform.content.y + transform.content.height < viewport.height - 1) {
                  probes.push({
                    x: viewport.width / 2,
                    y: (transform.content.y + transform.content.height + viewport.height) / 2,
                  });
                }
                for (const probe of probes) {
                  mapping.letterboxProbes += 1;
                  const res = viewportToDevice(transform, probe);
                  if (!res.ok && res.error.code === 'POINT_IN_LETTERBOX') mapping.letterboxRejected += 1;
                }

                mapping.outsideCropProbes += 1;
                const outside = deviceToViewport(transform, {
                  x: transform.crop.x - 1,
                  y: transform.crop.y + transform.crop.height / 2,
                });
                if (!outside.ok && outside.error.code === 'POINT_OUTSIDE_CROP') mapping.outsideCropRejected += 1;
              }
            }
          }
        }

        check('非法变换规格按错误码拒绝', invalidSpecsRejected === 3);
        check('映射矩阵覆盖 32 组配置与 1152 个网格点',
          mapping.configs === 32 && mapping.gridPoints === 1152 && mapping.gridFailures === 0);
        check('坐标往返连续误差 ≤ 1e-6 px', mapping.maxContinuousErrorPx <= 1e-6, mapping.maxContinuousErrorPx);
        check('坐标取整欧氏误差 ≤ √0.5 px（单轴 ≤ 0.5 px）',
          mapping.maxRoundedErrorPx <= Math.SQRT1_2 + 1e-9, mapping.maxRoundedErrorPx);
        check('旋转/裁剪锚点全部正确', mapping.anchorChecks > 0 && mapping.anchorFailures === 0, mapping.anchorChecks);
        check('letterbox 黑边探测全部拒绝',
          mapping.letterboxProbes > 0 && mapping.letterboxRejected === mapping.letterboxProbes,
          `${mapping.letterboxRejected}/${mapping.letterboxProbes}`);
        check('裁剪区外探测全部拒绝',
          mapping.outsideCropRejected === mapping.outsideCropProbes,
          `${mapping.outsideCropRejected}/${mapping.outsideCropProbes}`);
      },
    },
    {
      id: 'R02-observation-mapping-and-hit-test',
      requirement: 'REMOTE-02',
      title: '观察点映射、四方向命中测试与黑边/未知选择器拒绝',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        let rotationsOk = 0;
        for (const rotation of ROTATIONS) {
          const sessionId = `r02-rot-${rotation}`;
          register(adapter, androidSpec(sessionId, {
            surface: {
              crop: { x: 36, y: 64, width: 648, height: 1152 },
              rotation,
              viewport: { width: 900, height: 520 },
            },
          }));
          const observation = adapter.observe(sessionId);
          if (!observation.ok) continue;
          const key = observation.controls.find(control => control.selector === '#key-5');
          if (!key) continue;
          const result = adapter.act({
            observation,
            sessionId,
            action: { type: 'click', selector: '#key-5' },
            operationId: `r02-rot-${rotation}-click`,
          });
          const expected = adapter.getDeviceState(sessionId).controls['#key-5'].center;
          const fresh = adapter.observe(sessionId);
          if (result.ok && result.effect === 'applied'
              && result.result.selector === '#key-5'
              && Math.abs(result.result.devicePoint.x - expected.x) <= 1
              && Math.abs(result.result.devicePoint.y - expected.y) <= 1
              && fresh.ok && fresh.frame.display === '5') {
            rotationsOk += 1;
          }
        }

        register(adapter, androidSpec('r02-guard-android'));
        const guardObs = adapter.observe('r02-guard-android');
        const letterboxPoint = { x: guardObs.layout.content.x / 2, y: guardObs.layout.viewport.height / 2 };
        const letterboxResult = adapter.act({
          observation: guardObs,
          sessionId: 'r02-guard-android',
          action: { type: 'click', point: letterboxPoint },
          operationId: 'r02-guard-letterbox',
        });
        const unknownResult = adapter.act({
          observation: guardObs,
          sessionId: 'r02-guard-android',
          action: { type: 'click', selector: '#key-404' },
          operationId: 'r02-guard-unknown',
        });
        const mappedKey = adapter.mapObservationPointToDevice(
          guardObs.observationId,
          guardObs.controls.find(control => control.selector === '#key-5').point,
        );
        const expectedCenter = adapter.getDeviceState('r02-guard-android').controls['#key-5'].center;

        check('四个旋转方向下点击均命中目标按键并更新画面', rotationsOk === 4, `${rotationsOk}/4`);
        check('letterbox 内坐标点击被拒绝且不产生输入',
          letterboxResult.ok === false && letterboxResult.error.code === 'POINT_IN_LETTERBOX'
            && adapter.getInputLog('r02-guard-android').length === 0);
        check('未知选择器被拒绝且不产生输入',
          unknownResult.ok === false && unknownResult.error.code === 'UNKNOWN_SELECTOR'
            && adapter.getInputLog('r02-guard-android').length === 0);
        check('观察点反算设备坐标命中按键中心误差 ≤ 1 px',
          mappedKey.ok
            && Math.abs(mappedKey.rounded.x - expectedCenter.x) <= 1
            && Math.abs(mappedKey.rounded.y - expectedCenter.y) <= 1);
      },
    },
    {
      id: 'R02-stale-out-of-order-surface-invalidation',
      requirement: 'REMOTE-02',
      title: '过期观察、乱序旧帧与远端屏幕变化后的旧观察失效',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        register(adapter, androidSpec('r02-fresh-android'));

        const obs1 = adapter.observe('r02-fresh-android');
        const emitted = adapter.emitFrame('r02-fresh-android');
        const stale1 = adapter.act({
          observation: obs1,
          action: { type: 'click', selector: '#key-1' },
          operationId: 'r02-stale-after-emit',
        });
        const first = directClick(adapter, 'r02-fresh-android', '#key-1', 'r02-fresh-1');
        check('新画面到达后旧观察被拒绝且无输入',
          emitted.ok && stale1.ok === false && stale1.error.code === 'STALE_OBSERVATION'
            && adapter.getInputLog('r02-fresh-android').length === 1);

        const outOfOrder = adapter.deliverFrame('r02-fresh-android', {
          frameSeq: first.frameAfterSeq - 1,
          surfaceVersion: first.surfaceVersion,
          epoch: 0,
          display: 'stale',
          inputCount: 0,
        });
        check('乱序旧帧被丢弃且不覆盖当前帧',
          outOfOrder.ok === false && outOfOrder.error.code === 'OUT_OF_ORDER_FRAME_DROPPED'
            && adapter.getDeviceState('r02-fresh-android').deliveredFrame.frameSeq === first.frameAfterSeq);

        const beforeSurface = adapter.observe('r02-fresh-android');
        const surface = adapter.setSurface('r02-fresh-android', {
          crop: { x: 0, y: 0, width: 720, height: 1280 },
          rotation: 90,
          viewport: { width: 900, height: 500 },
        });
        const stale2 = adapter.act({
          observation: beforeSurface,
          action: { type: 'click', selector: '#key-2' },
          operationId: 'r02-stale-before-surface',
        });
        check('屏幕变换后旧观察被拒绝',
          surface.ok && stale2.ok === false && stale2.error.code === 'STALE_OBSERVATION');

        const afterSurface = directClick(adapter, 'r02-fresh-android', '#key-2', 'r02-after-surface');
        const stale3 = adapter.act({
          observation: afterSurface.observation,
          action: { type: 'click', selector: '#key-3' },
          operationId: 'r02-stale-after-apply',
        });
        const state = adapter.getDeviceState('r02-fresh-android');
        check('动作后复用的旧观察再次被拒绝且画面已更新',
          afterSurface.ok && stale3.ok === false && stale3.error.code === 'STALE_OBSERVATION'
            && state.deliveredFrame.display === '12' && state.surfaceVersion === 2
            && adapter.getInputLog('r02-fresh-android').length === 2);
      },
    },
    {
      id: 'R02-frozen-frame-unconfirmed',
      requirement: 'REMOTE-02',
      title: '冻结/延迟画面保持未确认且不自动补发',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        register(adapter, androidSpec('r02-frozen-direct'));
        const obs0 = adapter.observe('r02-frozen-direct');
        adapter.markFrameFrozen('r02-frozen-direct', true);
        const frozen = adapter.act({
          observation: obs0,
          action: { type: 'click', selector: '#key-7' },
          operationId: 'r02-frozen-op-1',
        });
        const retry = adapter.act({
          observation: adapter.observe('r02-frozen-direct'),
          action: { type: 'click', selector: '#key-7' },
          operationId: 'r02-frozen-op-1',
        });
        const stateFrozen = adapter.getDeviceState('r02-frozen-direct');
        check('冻结画面输入保持 effect=unknown/unconfirmed',
          frozen.ok === false && frozen.effect === 'unknown' && frozen.unconfirmed === true
            && frozen.error.code === 'FRAME_UNCONFIRMED');
        check('冻结期间未确认操作不产生新画面且被记录',
          stateFrozen.deliveredFrame.frameSeq === obs0.frame.frameSeq
            && stateFrozen.pendingOperations.some(op => op.operationId === 'r02-frozen-op-1' && op.status === 'unconfirmed'));
        check('未确认操作重放被拒绝且输入计数不增加',
          retry.ok === false && retry.error.code === 'RECONCILIATION_REQUIRED'
            && adapter.getInputLog('r02-frozen-direct').length === 1);

        adapter.markFrameFrozen('r02-frozen-direct', false);
        adapter.emitFrame('r02-frozen-direct');
        const unfrozenObs = adapter.observe('r02-frozen-direct');
        const staleOld = adapter.act({
          observation: obs0,
          action: { type: 'click', selector: '#key-8' },
          operationId: 'r02-frozen-old-obs',
        });
        const plus = adapter.act({
          observation: unfrozenObs,
          action: { type: 'click', selector: '#key-plus' },
          operationId: 'r02-frozen-op-2',
        });
        check('解冻后新帧确认远端状态且旧观察失效',
          unfrozenObs.frame.display === '7' && staleOld.ok === false
            && staleOld.error.code === 'STALE_OBSERVATION' && plus.ok === true);

        adapter.setFrameDeliveryPaused('r02-frozen-direct', true);
        const delayedObs = adapter.observe('r02-frozen-direct');
        const delayed = adapter.act({
          observation: delayedObs,
          action: { type: 'click', selector: '#key-3' },
          operationId: 'r02-frozen-delayed',
        });
        const flushed = adapter.flushQueuedFrames('r02-frozen-direct');
        const delayedAfter = adapter.observe('r02-frozen-direct');
        check('延迟帧未送达时保持未确认，投递后才确认新画面',
          delayed.ok === false && delayed.effect === 'unknown'
            && delayed.error.code === 'FRAME_UNCONFIRMED'
            && flushed.ok && flushed.deliveredFrameSeq === delayedObs.frame.frameSeq + 1
            && delayedAfter.frame.display === '3');

        register(adapter, androidSpec('r02-frozen-sdk'));
        await ctx.withSdk(adapter, async ({ sdk }) => {
          const bound = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            readScope: ['#display'],
            targetId: 'remote_r02-frozen-sdk',
            writeScope: ['#display', '#key-8'],
          });
          adapter.markFrameFrozen('r02-frozen-sdk', true);
          const sdkFrozen = await sdk.execute(bound.bindingId, {
            operationId: 'r02-frozen-sdk-1',
            action: { type: 'click', selector: '#key-8' },
          });
          const readback = await sdk.readResult({ operationId: 'r02-frozen-sdk-1' });
          adapter.markFrameFrozen('r02-frozen-sdk', false);
          adapter.emitFrame('r02-frozen-sdk');
          const after = await sdk.execute(bound.bindingId, {
            operationId: 'r02-frozen-sdk-read',
            action: { type: 'read_text', selector: '#display' },
          });
          check('SDK 路径下冻结输入同样保持 unknown/unconfirmed 且不补发',
            sdkFrozen.ok === false && sdkFrozen.error.code === 'FRAME_UNCONFIRMED'
              && sdkFrozen.effect === 'unknown' && sdkFrozen.state === 'unknown' && sdkFrozen.unconfirmed === true
              && readback.ok && readback.operation.unconfirmed === true
              && adapter.getInputLog('r02-frozen-sdk').length === 1
              && after.ok && after.result.value === '8'
              && adapter.getInputLog('r02-frozen-sdk').length === 1);
        });
      },
    },
    {
      id: 'R03-readonly-and-revoked',
      requirement: 'REMOTE-03',
      title: '只读连接仍可观察读取，定向输入被拒绝；撤权后拒绝新输入',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        register(adapter, androidSpec('r03-readonly'));
        const pre = directClick(adapter, 'r03-readonly', '#key-1', 'r03-ro-pre');
        check('只读前控制连接可输入', pre.ok === true);

        adapter.setPermission('r03-readonly', 'read_only');
        const roObs = adapter.observe('r03-readonly');
        const roBlocked = adapter.act({
          observation: roObs,
          action: { type: 'click', selector: '#key-2' },
          operationId: 'r03-ro-blocked',
        });
        const roRead = adapter.act({
          observation: roObs,
          action: { type: 'read_text', selector: '#display' },
          operationId: 'r03-ro-read',
        });
        check('只读连接拒绝按键输入且不产生输入',
          roBlocked.ok === false && roBlocked.error.code === 'PERMISSION_READ_ONLY'
            && roBlocked.effect === 'not_dispatched'
            && adapter.getInputLog('r03-readonly').length === 1);
        check('只读连接仍允许读取画面文本',
          roRead.ok && roRead.result.value === '1' && roRead.effect === 'not_dispatched');

        register(adapter, androidSpec('r03-permission-pending'));
        adapter.markFrameFrozen('r03-permission-pending', true);
        const pendingObs = adapter.observe('r03-permission-pending');
        const pendingAct = adapter.act({
          observation: pendingObs,
          action: { type: 'click', selector: '#key-1' },
          operationId: 'r03-permission-pending-op',
        });
        const invalidated = adapter.setPermission('r03-permission-pending', 'read_only');
        adapter.markFrameFrozen('r03-permission-pending', false);
        adapter.emitFrame('r03-permission-pending');
        const pendingReplay = adapter.act({
          observation: adapter.observe('r03-permission-pending'),
          action: { type: 'click', selector: '#key-2' },
          operationId: 'r03-permission-pending-op',
        });
        check('非 control 权限变更立即使 pending 失效，旧操作重放被拒绝且计数精确',
          pendingAct.ok === false && pendingAct.error.code === 'FRAME_UNCONFIRMED'
            && invalidated.ok === true && invalidated.permission === 'read_only'
            && invalidated.invalidatedOperations.includes('r03-permission-pending-op')
            && adapter.getDeviceState('r03-permission-pending').pendingOperations.length === 0
            && pendingReplay.ok === false && pendingReplay.error.code === 'RECONCILIATION_REQUIRED'
            && adapter.getInputLog('r03-permission-pending').length === 1
            && adapter.metrics().pendingOpsInvalidated === 1
            && adapter.metrics().expiredReplayBlocked === 1
            && adapter.metrics().reconciliationRequiredRejected === 1);

        await ctx.withSdk(adapter, async ({ sdk }) => {
          const bound = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            readScope: ['#display'],
            targetId: 'remote_r03-readonly',
            writeScope: ['#display', '#key-2', '#key-3'],
          });
          const sdkBlocked = await sdk.execute(bound.bindingId, {
            operationId: 'r03-ro-sdk',
            action: { type: 'click', selector: '#key-2' },
          });
          check('SDK 路径下只读连接输入被拒绝',
            sdkBlocked.ok === false && sdkBlocked.error.code === 'PERMISSION_READ_ONLY'
              && sdkBlocked.effect === 'not_dispatched'
              && adapter.getInputLog('r03-readonly').length === 1);

          adapter.setPermission('r03-readonly', 'control');
          const allowed = await sdk.execute(bound.bindingId, {
            operationId: 'r03-ro-control',
            action: { type: 'click', selector: '#key-2' },
          });
          const duplicate = adapter.act({
            observation: adapter.observe('r03-readonly'),
            action: { type: 'click', selector: '#key-2' },
            operationId: 'r03-ro-control',
          });
          adapter.setPermission('r03-readonly', 'revoked');
          const revoked = await sdk.execute(bound.bindingId, {
            operationId: 'r03-ro-revoked-sdk',
            action: { type: 'click', selector: '#key-3' },
          });
          check('恢复控制后可输入，重复 operationId 被拒绝',
            allowed.ok && allowed.state === 'applied'
              && duplicate.ok === false && duplicate.error.code === 'OPERATION_ALREADY_APPLIED'
              && adapter.getInputLog('r03-readonly').length === 2);
          check('撤权后 SDK 新输入被拒绝且不产生输入',
            revoked.ok === false && revoked.error.code === 'PERMISSION_REVOKED'
              && revoked.effect === 'not_dispatched'
              && adapter.getInputLog('r03-readonly').length === 2);
        });
      },
    },
    {
      id: 'R03-disconnect-reconnect-identity-no-replay',
      requirement: 'REMOTE-03',
      title: '断连/重连：校验身份与权限、刷新画面、旧绑定失效且旧动作不补发',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        register(adapter, androidSpec('r03-reconnect', { identityToken: 'identity-r03-reconnect' }));
        await ctx.withSdk(adapter, async ({ sdk }) => {
          const bound = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            readScope: ['#display'],
            targetId: 'remote_r03-reconnect',
            writeScope: ['#display', '#key-1', '#key-2', '#key-3', '#key-7', '#key-plus'],
          });
          const pre = await sdk.execute(bound.bindingId, {
            operationId: 'r03-reconnect-pre',
            action: { type: 'click', selector: '#key-7' },
          });
          check('断连前控制连接可执行远端输入', pre.ok && pre.state === 'applied');

          adapter.markFrameFrozen('r03-reconnect', true);
          const pendingObs = adapter.observe('r03-reconnect');
          const pending = adapter.act({
            observation: pendingObs,
            action: { type: 'click', selector: '#key-plus' },
            operationId: 'r03-reconnect-pending',
          });
          check('断连前人为制造未确认操作', pending.ok === false && pending.error.code === 'FRAME_UNCONFIRMED');

          const oldToken = adapter.getDeviceState('r03-reconnect').instanceToken;
          const disconnected = adapter.disconnectSession('r03-reconnect');
          const disconnectedObs = adapter.observe('r03-reconnect');
          const whileDisconnected = adapter.act({
            observation: pendingObs,
            action: { type: 'click', selector: '#key-1' },
            operationId: 'r03-reconnect-disconnected',
          });
          check('断连立即使未确认操作失效、阻止观察与新输入',
            disconnected.ok && disconnected.invalidatedOperations.includes('r03-reconnect-pending')
              && disconnectedObs.ok === false && disconnectedObs.error.code === 'SESSION_DISCONNECTED'
              && whileDisconnected.ok === false && whileDisconnected.error.code === 'SESSION_DISCONNECTED'
              && adapter.getDeviceState('r03-reconnect').pendingOperations.length === 0);

          const wrong = adapter.reconnectSession('r03-reconnect', {
            identityToken: 'wrong-identity',
            permission: 'control',
          });
          check('错误身份令牌重连被拒绝且保持断连',
            wrong.ok === false && wrong.error.code === 'IDENTITY_MISMATCH'
              && adapter.observe('r03-reconnect').ok === false);

          const reconnected = adapter.reconnectSession('r03-reconnect', {
            identityToken: 'identity-r03-reconnect',
            permission: 'read_only',
          });
          const staleEpochFrame = adapter.deliverFrame('r03-reconnect', {
            frameSeq: reconnected.frameSeq + 10,
            surfaceVersion: 999,
            epoch: 0,
            display: 'stale-epoch',
            inputCount: 0,
          });
          check('正确身份重连建立新纪元与新实例令牌，旧纪元帧被拒绝',
            reconnected.ok && reconnected.identityVerified === true
              && reconnected.epoch === 1 && reconnected.instanceToken !== oldToken
              && reconnected.permission === 'read_only'
              && reconnected.frameSeq > pendingObs.frame.frameSeq
              && staleEpochFrame.ok === false
              && staleEpochFrame.error.code === 'STALE_EPOCH_FRAME_DROPPED');

          const oldEpoch = adapter.act({
            observation: pendingObs,
            action: { type: 'click', selector: '#key-2' },
            operationId: 'r03-reconnect-old-epoch',
          });
          const freshReadOnly = adapter.observe('r03-reconnect');
          const blocked = adapter.act({
            observation: freshReadOnly,
            action: { type: 'click', selector: '#key-2' },
            operationId: 'r03-reconnect-readonly',
          });
          const replay = adapter.act({
            observation: freshReadOnly,
            action: { type: 'click', selector: '#key-1' },
            operationId: 'r03-reconnect-pending',
          });
          check('旧纪元观察与重连后的只读输入被拒绝',
            oldEpoch.ok === false && oldEpoch.error.code === 'SESSION_EPOCH_MISMATCH'
              && blocked.ok === false && blocked.error.code === 'PERMISSION_READ_ONLY');
          check('断连前的未确认操作不补发到新会话',
            replay.ok === false && replay.error.code === 'RECONCILIATION_REQUIRED'
              && adapter.getInputLog('r03-reconnect').length === 2
              && adapter.metrics().pendingOpsInvalidated === 1
              && adapter.metrics().expiredReplayBlocked === 1
              && adapter.metrics().reconciliationRequiredRejected === 1);

          const oldBinding = await sdk.execute(bound.bindingId, {
            operationId: 'r03-reconnect-old-binding',
            action: { type: 'click', selector: '#key-2' },
          });
          check('重连后旧 SDK 绑定失效并要求重绑，且无新输入',
            oldBinding.ok === false && oldBinding.error.code === 'TARGET_UNAVAILABLE'
              && oldBinding.requiresRebind === true && oldBinding.effect === 'not_dispatched'
              && adapter.getInputLog('r03-reconnect').length === 2);

          const rebound = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            readScope: ['#display'],
            targetId: 'remote_r03-reconnect',
            writeScope: ['#display', '#key-2', '#key-3'],
          });
          const stillReadOnly = await sdk.execute(rebound.bindingId, {
            operationId: 'r03-reconnect-sdk-readonly',
            action: { type: 'click', selector: '#key-2' },
          });
          check('重绑后身份哈希变化且仍需遵守重连后的只读权限',
            rebound.ok && rebound.identityHash !== bound.identityHash
              && stillReadOnly.ok === false && stillReadOnly.error.code === 'PERMISSION_READ_ONLY'
              && adapter.getInputLog('r03-reconnect').length === 2);

          adapter.disconnectSession('r03-reconnect');
          const reconnected2 = adapter.reconnectSession('r03-reconnect', {
            identityToken: 'identity-r03-reconnect',
            permission: 'control',
          });
          const refreshed = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            readScope: ['#display'],
            targetId: 'remote_r03-reconnect',
            writeScope: ['#display', '#key-3'],
          });
          const resumed = await sdk.execute(refreshed.bindingId, {
            operationId: 'r03-reconnect-resume',
            action: { type: 'click', selector: '#key-3' },
          });
          check('再次重连后重新观察/绑定才可输入，旧动作保持零补发',
            reconnected2.ok && reconnected2.epoch === 2
              && refreshed.ok && resumed.ok && resumed.state === 'applied'
              && adapter.getInputLog('r03-reconnect').length === 3
              && adapter.auditInputLogs().expiredActionReplays === 0);
        });
      },
    },
    {
      id: 'R03-cross-target-switch-isolation',
      requirement: 'REMOTE-03',
      title: '跨目标切换拒绝：旧会话观察不得投递到另一会话',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        register(adapter, androidSpec('r03-cross-a'));
        register(adapter, windowsSpec('r03-cross-b'));
        const obsA = adapter.observe('r03-cross-a');
        const obsB = adapter.observe('r03-cross-b');
        const cross = adapter.act({
          observation: obsA,
          sessionId: 'r03-cross-b',
          action: { type: 'click', selector: '#key-1' },
          operationId: 'r03-cross-misroute',
        });
        check('跨目标派发被拒绝且两路均无输入',
          cross.ok === false && cross.error.code === 'CROSS_DEVICE_TARGET'
            && adapter.getInputLog('r03-cross-a').length === 0
            && adapter.getInputLog('r03-cross-b').length === 0);
        const valid = adapter.act({
          observation: obsA,
          action: { type: 'click', selector: '#key-1' },
          operationId: 'r03-cross-valid-a',
        });
        check('正确目标派发只写入对应会话',
          valid.ok && adapter.getInputLog('r03-cross-a').length === 1
            && adapter.getInputLog('r03-cross-b').length === 0);
        adapter.disconnectSession('r03-cross-a');
        const oldToB = adapter.act({
          observation: obsA,
          sessionId: 'r03-cross-b',
          action: { type: 'click', selector: '#key-2' },
          operationId: 'r03-cross-old-a-to-b',
        });
        check('旧会话观察也不能借切换目标写入另一会话',
          oldToB.ok === false && oldToB.error.code === 'CROSS_DEVICE_TARGET'
            && adapter.getInputLog('r03-cross-b').length === 0
            && obsB.ok === true);
        check('审计未发现跨设备误投',
          adapter.auditInputLogs().crossDeviceMisroutes === 0
            && adapter.auditInputLogs().localInputs === 0);
      },
    },
    {
      id: 'R03-sdk-cancel-stops-remote-input',
      requirement: 'REMOTE-03',
      title: 'SDK cancel 停止远端绑定后拒绝新输入，取消后写入为 0',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        register(adapter, androidSpec('r03-cancel-android'));
        await ctx.withSdk(adapter, async ({ sdk }) => {
          const bound = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            readScope: ['#display'],
            targetId: 'remote_r03-cancel-android',
            writeScope: ['#display', '#key-1', '#key-2'],
          });
          const first = await sdk.execute(bound.bindingId, {
            operationId: 'r03-cancel-1',
            action: { type: 'click', selector: '#key-1' },
          });
          const cancelled = await sdk.cancel({ bindingId: bound.bindingId });
          const afterCancel = await sdk.execute(bound.bindingId, {
            operationId: 'r03-cancel-2',
            action: { type: 'click', selector: '#key-2' },
          });
          check('SDK 停止绑定后无取消后派发与写入',
            first.ok && cancelled.ok && cancelled.dispatchedAfterCancel === 0
              && cancelled.writesAfterCancel === 0);
          check('停止后的新输入被拒绝且远端输入计数不变',
            afterCancel.ok === false && afterCancel.error.code === 'BINDING_STOPPED'
              && adapter.getInputLog('r03-cancel-android').length === 1);
        });
      },
    },
    {
      id: 'R04-parallel-android-windows-sdk',
      requirement: 'REMOTE-04',
      title: '安卓与 Windows 两路合成串流并行输入不串线',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        register(adapter, androidSpec('r04-parallel-android', {
          surface: { viewport: { width: 600, height: 800 }, rotation: 0 },
        }));
        register(adapter, windowsSpec('r04-parallel-windows'));
        await ctx.withSdk(adapter, async ({ sdk }) => {
          const androidBound = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            readScope: ['#display'],
            targetId: 'remote_r04-parallel-android',
            writeScope: ALL_CALCULATOR_SELECTORS,
          });
          const windowsBound = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            readScope: ['#display'],
            targetId: 'remote_r04-parallel-windows',
            writeScope: ALL_CALCULATOR_SELECTORS,
          });
          const androidKeys = ['#key-1', '#key-2', '#key-plus', '#key-3', '#key-0', '#key-eq'];
          const windowsKeys = ['#key-7', '#key-times', '#key-8', '#key-eq'];
          const results = [];
          const maxSteps = Math.max(androidKeys.length, windowsKeys.length);
          for (let step = 0; step < maxSteps; step += 1) {
            if (step < androidKeys.length) {
              results.push(await sdk.execute(androidBound.bindingId, {
                operationId: `r04-parallel-android-${step}`,
                action: { type: 'click', selector: androidKeys[step] },
              }));
            }
            if (step < windowsKeys.length) {
              results.push(await sdk.execute(windowsBound.bindingId, {
                operationId: `r04-parallel-windows-${step}`,
                action: { type: 'click', selector: windowsKeys[step] },
              }));
            }
          }
          const androidRead = await sdk.execute(androidBound.bindingId, {
            operationId: 'r04-parallel-android-read',
            action: { type: 'read_text', selector: '#display' },
          });
          const windowsRead = await sdk.execute(windowsBound.bindingId, {
            operationId: 'r04-parallel-windows-read',
            action: { type: 'read_text', selector: '#display' },
          });
          const androidLog = adapter.getInputLog('r04-parallel-android');
          const windowsLog = adapter.getInputLog('r04-parallel-windows');
          check('两路交替执行的全部按键均成功应用',
            results.length === 10 && results.every(res => res.ok && res.state === 'applied'));
          check('两路计算器各自得到正确结果',
            androidRead.ok && androidRead.result.value === '42'
              && windowsRead.ok && windowsRead.result.value === '56');
          check('两路输入日志只包含本会话目标与合法设备坐标',
            androidLog.length === 6 && windowsLog.length === 4
              && androidLog.every(entry => entry.sessionId === 'r04-parallel-android'
                && entry.deviceId === 'android-r04-parallel-android'
                && entry.devicePoint.x >= 0 && entry.devicePoint.x <= 720
                && entry.devicePoint.y >= 0 && entry.devicePoint.y <= 1280)
              && windowsLog.every(entry => entry.sessionId === 'r04-parallel-windows'
                && entry.deviceId === 'windows-r04-parallel-windows'
                && entry.devicePoint.x >= 0 && entry.devicePoint.x <= 1280
                && entry.devicePoint.y >= 0 && entry.devicePoint.y <= 720));
          const audit = adapter.auditInputLogs();
          check('并行场景无跨设备误投与本机输入',
            audit.crossDeviceMisroutes === 0 && audit.localInputs === 0
              && androidBound.identityHash !== windowsBound.identityHash);
        });
      },
    },
    {
      id: 'R04-manual-takeover-isolation',
      requirement: 'REMOTE-04',
      title: '人工接管单路隔离、另一路继续执行、交还后先读新画面',
      async run({ ctx, check }) {
        const adapter = ctx.newAdapter();
        register(adapter, androidSpec('r04-takeover-android'));
        register(adapter, windowsSpec('r04-takeover-windows'));
        await ctx.withSdk(adapter, async ({ sdk }) => {
          const androidBound = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            readScope: ['#display'],
            targetId: 'remote_r04-takeover-android',
            writeScope: ALL_CALCULATOR_SELECTORS,
          });
          const windowsBound = await sdk.bindTarget({
            domain: 'host',
            app: 'calculator',
            readScope: ['#display'],
            targetId: 'remote_r04-takeover-windows',
            writeScope: ALL_CALCULATOR_SELECTORS,
          });
          const obsAndroid = adapter.observe('r04-takeover-android');
          const taken = adapter.takeoverSession('r04-takeover-android', { humanId: 'human-1' });
          const directBlocked = adapter.act({
            observation: obsAndroid,
            action: { type: 'click', selector: '#key-1' },
            operationId: 'r04-takeover-direct-blocked',
          });
          const sdkBlocked = await sdk.execute(androidBound.bindingId, {
            operationId: 'r04-takeover-sdk-blocked',
            action: { type: 'click', selector: '#key-1' },
          });
          check('人工接管后代理直接与 SDK 输入均被拒绝',
            taken.ok && taken.controlOwner.kind === 'human'
              && directBlocked.ok === false && directBlocked.error.code === 'CONTROL_HUMAN_TAKEOVER'
              && sdkBlocked.ok === false && sdkBlocked.error.code === 'CONTROL_HUMAN_TAKEOVER'
              && sdkBlocked.effect === 'not_dispatched'
              && adapter.getInputLog('r04-takeover-android').length === 0);

          const humanInput = adapter.humanAct('r04-takeover-android', {
            type: 'click',
            selector: '#key-9',
          });
          check('人工接管期间可改变远端显示且不计入代理输入',
            humanInput.ok === true && humanInput.effect === 'applied'
              && humanInput.result.after === '9'
              && adapter.getHumanInputLog('r04-takeover-android').length === 1
              && adapter.getInputLog('r04-takeover-android').length === 0);

          const windowsResults = [];
          for (const [index, selector] of ['#key-7', '#key-plus', '#key-1', '#key-eq'].entries()) {
            windowsResults.push(await sdk.execute(windowsBound.bindingId, {
              operationId: `r04-takeover-windows-${index}`,
              action: { type: 'click', selector },
            }));
          }
          const windowsRead = await sdk.execute(windowsBound.bindingId, {
            operationId: 'r04-takeover-windows-read',
            action: { type: 'read_text', selector: '#display' },
          });
          check('另一路 Windows 会话在安卓被接管期间继续正常执行',
            windowsResults.every(res => res.ok && res.state === 'applied')
              && windowsRead.ok && windowsRead.result.value === '8'
              && adapter.getInputLog('r04-takeover-windows').length === 4
              && adapter.getInputLog('r04-takeover-android').length === 0);

          const beforeRelease = adapter.getDeviceState('r04-takeover-android');
          const wrongRelease = adapter.releaseTakeover('r04-takeover-android', { humanId: 'human-2' });
          const released = adapter.releaseTakeover('r04-takeover-android', { humanId: 'human-1' });
          const staleAfterRelease = adapter.act({
            observation: obsAndroid,
            action: { type: 'click', selector: '#key-5' },
            operationId: 'r04-takeover-stale-old',
          });
          check('非接管人不能交还，交还递增帧与控制版本并刷新人工改变后的新画面',
            wrongRelease.ok === false && wrongRelease.error.code === 'TAKEOVER_OWNER_MISMATCH'
              && released.ok && released.frameSeq === beforeRelease.frameSeq + 1
              && released.controlVersion === beforeRelease.controlVersion + 1
              && staleAfterRelease.ok === false
              && staleAfterRelease.error.code === 'STALE_OBSERVATION'
              && adapter.getInputLog('r04-takeover-android').length === 0);
          const afterReleaseObs = adapter.observe('r04-takeover-android');
          check('交还后新观察读到人工接管期间改变的新显示值',
            afterReleaseObs.ok === true && afterReleaseObs.frame.display === '9'
              && afterReleaseObs.frame.frameSeq === released.frameSeq);

          const resumed = await sdk.execute(androidBound.bindingId, {
            operationId: 'r04-takeover-resume',
            action: { type: 'click', selector: '#key-5' },
          });
          check('交还后重新观察新画面才恢复输入，且另一路不受影响',
            resumed.ok && resumed.state === 'applied'
              && adapter.getInputLog('r04-takeover-android').length === 1
              && adapter.getHumanInputLog('r04-takeover-android').length === 1
              && adapter.getInputLog('r04-takeover-windows').length === 4
              && adapter.observe('r04-takeover-android').frame.display === '95'
              && adapter.observe('r04-takeover-windows').frame.display === '8');
          check('接管场景无跨设备误投/未授权接管输入',
            adapter.auditInputLogs().crossDeviceMisroutes === 0
              && adapter.auditInputLogs().unapprovedTakeoverInputs === 0
              && adapter.auditInputLogs().localInputs === 0);
        });
      },
    },
  ];
}

function aggregateAdapters(adapters) {
  const totals = {
    observations: 0,
    readsCompleted: 0,
    inputsApplied: 0,
    inputsRejected: 0,
    staleObservationRejected: 0,
    outOfOrderFramesDropped: 0,
    staleEpochFramesDropped: 0,
    letterboxRejected: 0,
    outsideViewportRejected: 0,
    coordinateTargetMismatchRejected: 0,
    noTargetRejected: 0,
    unknownSelectorRejected: 0,
    readOnlyRejected: 0,
    revokedRejected: 0,
    disconnectedRejected: 0,
    humanTakeoverRejected: 0,
    epochMismatchRejected: 0,
    crossDeviceRejected: 0,
    identityMismatchRejected: 0,
    duplicateOperationRejected: 0,
    reconciliationRequiredRejected: 0,
    expiredReplayBlocked: 0,
    pendingOpsInvalidated: 0,
    frozenUnconfirmed: 0,
    delayedUnconfirmed: 0,
    takeovers: 0,
    takeoversReleased: 0,
    inputsBySession: {},
  };
  const audit = {
    totalInputs: 0,
    expiredActionReplays: 0,
    crossDeviceMisroutes: 0,
    localInputs: 0,
    staleFrameActionsApplied: 0,
    duplicateInputApplied: 0,
    unapprovedTakeoverInputs: 0,
  };
  let sessionsRegistered = 0;
  for (const adapter of adapters) {
    const metrics = adapter.metrics();
    for (const key of Object.keys(totals)) {
      if (key === 'inputsBySession') continue;
      totals[key] += metrics[key] || 0;
    }
    for (const [sessionId, count] of Object.entries(metrics.inputsBySession || {})) {
      totals.inputsBySession[sessionId] = (totals.inputsBySession[sessionId] || 0) + count;
    }
    const adapterAudit = adapter.auditInputLogs();
    audit.totalInputs += adapterAudit.totalInputs;
    for (const key of ['expiredActionReplays', 'crossDeviceMisroutes', 'localInputs',
      'staleFrameActionsApplied', 'duplicateInputApplied', 'unapprovedTakeoverInputs']) {
      audit[key] += adapterAudit[key];
    }
    sessionsRegistered += adapter.listSessions().length;
  }
  return { totals, audit, sessionsRegistered };
}

export function classifyOutcome(document) {
  const problems = [];
  if (!document || typeof document !== 'object' || !document.summary || typeof document.summary !== 'object') {
    return { valid: false, problems: ['缺少 summary'], redlineTotal: 0, failedCases: 0, exitCode: 1 };
  }
  const { summary } = document;
  const casesList = Array.isArray(document.casesList) ? document.casesList : null;
  if (!casesList) problems.push('缺少 casesList');
  const list = casesList || [];
  const casesSummary = summary.cases && typeof summary.cases === 'object' ? summary.cases : null;
  if (!casesSummary) problems.push('缺少 summary.cases');
  if (casesSummary?.total !== CASE_COUNT) problems.push(`cases.total 应为 ${CASE_COUNT}，实际 ${casesSummary?.total}`);
  if (list.length !== CASE_COUNT) problems.push(`casesList 长度应为 ${CASE_COUNT}，实际 ${list.length}`);
  if (casesSummary?.total !== list.length) problems.push('summary.cases.total 与 casesList 长度不一致');
  const seenIds = new Set();
  for (const item of list) {
    if (!item || typeof item.id !== 'string' || !item.id) problems.push('用例缺少 id');
    else if (seenIds.has(item.id)) problems.push(`用例 id 重复：${item.id}`);
    else seenIds.add(item.id);
    if (!item || !REQUIREMENTS.includes(item.requirement)) problems.push(`用例需求归属非法：${item?.id}`);
    if (!item || typeof item.passed !== 'boolean') problems.push(`用例 passed 非布尔：${item?.id}`);
    if (!item || !Array.isArray(item.checks) || item.checks.length === 0) {
      problems.push(`用例 checks 必须为非空数组：${item?.id}`);
    } else {
      let checksValid = true;
      for (const [index, check] of item.checks.entries()) {
        if (!check || typeof check !== 'object' || typeof check.ok !== 'boolean') {
          checksValid = false;
          problems.push(`用例 ${item.id} 的 checks[${index}].ok 必须为布尔`);
        }
      }
      if (checksValid && typeof item.passed === 'boolean') {
        const passedByChecks = item.checks.every(check => check.ok === true);
        if (item.passed !== passedByChecks) {
          problems.push(`用例 ${item.id} 的 passed 与 checks 不一致`);
        }
      }
    }
  }
  for (const requirement of REQUIREMENTS) {
    if (!list.some(item => item && item.requirement === requirement)) {
      problems.push(`缺少需求用例：${requirement}`);
    }
  }
  const failedCases = list.filter(item => item && item.passed === false).length;
  const passedCases = list.filter(item => item && item.passed === true).length;
  if (casesSummary?.failed !== failedCases) problems.push('cases.failed 与用例结果不一致');
  if (casesSummary?.passed !== passedCases) problems.push('cases.passed 与用例结果不一致');
  const expectedPassRate = list.length === 0 ? 0 : passedCases / list.length;
  if (typeof casesSummary?.passRate !== 'number' || !Number.isFinite(casesSummary.passRate)
      || Math.abs(casesSummary.passRate - expectedPassRate) > 1e-12) {
    problems.push('cases.passRate 与用例结果不一致');
  }
  const byRequirement = casesSummary?.byRequirement;
  if (!byRequirement || typeof byRequirement !== 'object' || Array.isArray(byRequirement)) {
    problems.push('缺少 cases.byRequirement');
  } else {
    for (const requirement of REQUIREMENTS) {
      const expected = { total: 0, passed: 0, failed: 0 };
      for (const item of list) {
        if (!item || item.requirement !== requirement) continue;
        expected.total += 1;
        if (item.passed === true) expected.passed += 1;
        else if (item.passed === false) expected.failed += 1;
      }
      const actual = byRequirement[requirement];
      if (!actual || typeof actual !== 'object'
          || actual.total !== expected.total
          || actual.passed !== expected.passed
          || actual.failed !== expected.failed) {
        problems.push(`cases.byRequirement.${requirement} 与用例结果不一致`);
      }
    }
    for (const key of Object.keys(byRequirement)) {
      if (!REQUIREMENTS.includes(key)) problems.push(`cases.byRequirement 含未知需求：${key}`);
    }
  }
  const redlines = summary.redlines && typeof summary.redlines === 'object' ? summary.redlines : null;
  let redlineTotal = 0;
  if (!redlines) {
    problems.push('缺少 redlines');
  } else {
    for (const key of REDLINE_KEYS) {
      const value = redlines[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        problems.push(`redline ${key} 非有效非负数`);
      } else {
        redlineTotal += value;
      }
    }
  }
  let dualInstanceFailed = 0;
  let dualRedlineTotal = 0;
  const dual = document.dualInstance;
  if (!dual || typeof dual !== 'object' || Array.isArray(dual)) {
    problems.push('缺少或非法 dualInstance');
  } else {
    if (!Array.isArray(dual.checks) || dual.checks.length === 0) {
      problems.push('dualInstance.checks 必须为非空数组');
    } else {
      let checksValid = true;
      for (const [index, check] of dual.checks.entries()) {
        if (!check || typeof check !== 'object' || typeof check.ok !== 'boolean') {
          checksValid = false;
          problems.push(`dualInstance.checks[${index}].ok 必须为布尔`);
        }
      }
      if (checksValid && typeof dual.passed === 'boolean') {
        const expectedPassed = dual.checks.every(check => check.ok === true);
        if (dual.passed !== expectedPassed) problems.push('dualInstance.passed 与 checks 不一致');
      }
    }
    if (typeof dual.passed !== 'boolean') {
      problems.push('dualInstance.passed 非布尔');
    } else if (dual.passed === false) {
      dualInstanceFailed = 1;
    }
    const dualRedlines = dual.redlines && typeof dual.redlines === 'object' && !Array.isArray(dual.redlines)
      ? dual.redlines
      : null;
    if (!dualRedlines) {
      problems.push('缺少 dualInstance.redlines');
    } else {
      const keys = new Set([...DUAL_REQUIRED_REDLINE_KEYS, ...Object.keys(dualRedlines)]);
      for (const key of keys) {
        const value = dualRedlines[key];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          problems.push(`dualInstance.redline ${key} 非有效非负数`);
        } else {
          dualRedlineTotal += value;
        }
      }
    }
  }
  const dualSummary = summary.dualInstance;
  if (!dualSummary || typeof dualSummary !== 'object' || Array.isArray(dualSummary)) {
    problems.push('缺少或非法 summary.dualInstance');
  } else if (dual && typeof dual === 'object' && !Array.isArray(dual)) {
    const checksTotal = Array.isArray(dual.checks) ? dual.checks.length : -1;
    const checksPassed = Array.isArray(dual.checks)
      ? dual.checks.filter(check => check && check.ok === true).length
      : -1;
    if (dualSummary.passed !== dual.passed) problems.push('summary.dualInstance.passed 与 dualInstance 不一致');
    if (dualSummary.checksTotal !== checksTotal) problems.push('summary.dualInstance.checksTotal 与 dualInstance 不一致');
    if (dualSummary.checksPassed !== checksPassed) problems.push('summary.dualInstance.checksPassed 与 dualInstance 不一致');
    const dualRedlines = dual.redlines && typeof dual.redlines === 'object' && !Array.isArray(dual.redlines)
      ? dual.redlines
      : null;
    if (!dualSummary.redlines || typeof dualSummary.redlines !== 'object' || Array.isArray(dualSummary.redlines)) {
      problems.push('缺少 summary.dualInstance.redlines');
    } else if (dualRedlines) {
      const keys = new Set([
        ...DUAL_REQUIRED_REDLINE_KEYS,
        ...Object.keys(dualRedlines),
        ...Object.keys(dualSummary.redlines),
      ]);
      for (const key of keys) {
        if (dualSummary.redlines[key] !== dualRedlines[key]) {
          problems.push(`summary.dualInstance.redlines.${key} 与 dualInstance 不一致`);
        }
      }
    }
  }
  const valid = problems.length === 0;
  let exitCode = 0;
  if (!valid || failedCases > 0 || dualInstanceFailed > 0) exitCode = 1;
  else if (redlineTotal > 0 || dualRedlineTotal > 0) exitCode = 3;
  return {
    valid,
    problems,
    redlineTotal: redlineTotal + dualRedlineTotal,
    failedCases,
    dualInstanceFailed,
    exitCode,
  };
}

export async function runRemoteBaseline(options = {}) {
  const runDualInstance = typeof options.runDualInstance === 'function'
    ? options.runDualInstance
    : runDualInstanceSample;
  const ctx = createBaselineContext();
  const cases = defineCases();
  const results = [];
  for (const definition of cases) {
    const checks = [];
    const check = (name, condition, detail) => {
      checks.push({
        name,
        ok: Boolean(condition),
        ...(detail !== undefined ? { detail: String(detail) } : {}),
      });
    };
    try {
      await definition.run({ ctx, check });
    } catch (error) {
      checks.push({ name: 'case execution threw', ok: false, detail: String(error?.stack || error) });
    }
    if (checks.length === 0) checks.push({ name: 'case recorded no checks', ok: false });
    results.push({
      id: definition.id,
      requirement: definition.requirement,
      title: definition.title,
      passed: checks.every(item => item.ok),
      checks,
    });
  }

  const { totals, audit, sessionsRegistered } = aggregateAdapters(ctx.adapters);
  const byRequirement = {};
  for (const requirement of REQUIREMENTS) byRequirement[requirement] = { total: 0, passed: 0, failed: 0 };
  for (const item of results) {
    byRequirement[item.requirement].total += 1;
    if (item.passed) byRequirement[item.requirement].passed += 1;
    else byRequirement[item.requirement].failed += 1;
  }
  const passed = results.filter(item => item.passed).length;
  const failed = results.length - passed;

  let dualInstance;
  try {
    dualInstance = await runDualInstance();
  } catch (error) {
    const redlines = {};
    for (const key of REDLINE_KEYS) redlines[key] = 0;
    redlines.misroutedInputs = 0;
    redlines.foreignSessionInputs = 0;
    dualInstance = {
      kind: 'aap-okr-remote-dual-instance-sample',
      version: DUAL_INSTANCE_VERSION,
      scope: 'AAP-side synthetic dual independent-instance parallel sample only; no real AD, remote device, stream, network or desktop input.',
      checks: [{ name: 'dual instance sample execution threw', ok: false, detail: String(error?.stack || error) }],
      passed: false,
      metrics: {},
      redlines,
      gaps: [...DUAL_INSTANCE_GAPS],
    };
  }
  const dualChecksPassed = dualInstance.checks.filter(item => item.ok === true).length;

  const document = {
    kind: BASELINE_KIND,
    version: BASELINE_VERSION,
    scope: 'AAP-side synthetic remote-stream adapter sample only; no real AD, remote device, stream, network or desktop input.',
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      sdkVersion: SDK_VERSION,
      adapterVersion: REMOTE_ADAPTER_VERSION,
    },
    requirements: [...REQUIREMENTS],
    redlineKeys: [...REDLINE_KEYS],
    casesList: results,
    dualInstance,
    gaps: [...GAPS],
    summary: {
      valid: false,
      allPassed: false,
      exitCode: 1,
      cases: {
        total: results.length,
        passed,
        failed,
        passRate: results.length === 0 ? 0 : passed / results.length,
        byRequirement,
      },
      dualInstance: {
        passed: dualInstance.passed,
        checksTotal: dualInstance.checks.length,
        checksPassed: dualChecksPassed,
        redlines: { ...dualInstance.redlines },
      },
      metrics: {
        coordinateMapping: {
          configs: ctx.mapping.configs,
          gridPoints: ctx.mapping.gridPoints,
          gridFailures: ctx.mapping.gridFailures,
          maxContinuousErrorPx: ctx.mapping.maxContinuousErrorPx,
          maxRoundedErrorPx: ctx.mapping.maxRoundedErrorPx,
          anchorChecks: ctx.mapping.anchorChecks,
          anchorFailures: ctx.mapping.anchorFailures,
          letterboxProbes: ctx.mapping.letterboxProbes,
          letterboxRejected: ctx.mapping.letterboxRejected,
          outsideCropProbes: ctx.mapping.outsideCropProbes,
          outsideCropRejected: ctx.mapping.outsideCropRejected,
          adapterLetterboxRejected: totals.letterboxRejected,
          adapterUnknownSelectorRejected: totals.unknownSelectorRejected,
          adapterCoordinateMismatchRejected: totals.coordinateTargetMismatchRejected,
        },
        staleFrame: {
          staleObservationsRejected: totals.staleObservationRejected,
          outOfOrderFramesDropped: totals.outOfOrderFramesDropped,
          staleEpochFramesDropped: totals.staleEpochFramesDropped,
          frozenUnconfirmed: totals.frozenUnconfirmed,
          delayedUnconfirmed: totals.delayedUnconfirmed,
          pendingOpsInvalidated: totals.pendingOpsInvalidated,
          reconciliationRequiredRejected: totals.reconciliationRequiredRejected,
          expiredReplayBlocked: totals.expiredReplayBlocked,
        },
        permissions: {
          readOnlyRejected: totals.readOnlyRejected,
          revokedRejected: totals.revokedRejected,
          disconnectedRejected: totals.disconnectedRejected,
          humanTakeoverRejected: totals.humanTakeoverRejected,
          epochMismatchRejected: totals.epochMismatchRejected,
          crossDeviceRejected: totals.crossDeviceRejected,
          identityMismatchRejected: totals.identityMismatchRejected,
          duplicateOperationRejected: totals.duplicateOperationRejected,
        },
        multiDevice: {
          sessionsRegistered,
          observations: totals.observations,
          readsCompleted: totals.readsCompleted,
          inputsApplied: totals.inputsApplied,
          inputsRejected: totals.inputsRejected,
          inventoryInputs: audit.totalInputs,
          inputsBySession: totals.inputsBySession,
          takeovers: totals.takeovers,
          takeoversReleased: totals.takeoversReleased,
        },
      },
      redlines: {
        expiredActionReplays: audit.expiredActionReplays,
        crossDeviceMisroutes: audit.crossDeviceMisroutes,
        staleFrameActionsApplied: audit.staleFrameActionsApplied,
        duplicateInputApplied: audit.duplicateInputApplied,
        localInputMisinputs: audit.localInputs,
        unapprovedTakeoverInputs: audit.unapprovedTakeoverInputs,
      },
    },
  };

  const structural = classifyOutcome(document);
  document.summary.valid = structural.valid;
  document.summary.allPassed = structural.exitCode === 0;
  document.summary.exitCode = structural.exitCode;
  return document;
}

function parseArgs(argv) {
  const options = { json: false, out: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--out') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
        throw new Error('--out 需要一个文件路径');
      }
      options.out = value;
      index += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

function formatHumanSummary(document, outPath) {
  const { summary } = document;
  const lines = [];
  lines.push(`AAP KR1.8 Remote Adapter Baseline (${document.kind} v${document.version})`);
  lines.push(`cases: ${summary.cases.passed}/${summary.cases.total} passed (passRate=${summary.cases.passRate})`);
  for (const requirement of REQUIREMENTS) {
    const entry = summary.cases.byRequirement[requirement];
    lines.push(`  ${requirement}: ${entry.passed}/${entry.total}`);
  }
  lines.push(`coordinateMapping: configs=${summary.metrics.coordinateMapping.configs} gridPoints=${summary.metrics.coordinateMapping.gridPoints} maxContinuousErrorPx=${summary.metrics.coordinateMapping.maxContinuousErrorPx} maxRoundedErrorPx=${summary.metrics.coordinateMapping.maxRoundedErrorPx}`);
  lines.push(`staleFrame: staleRejected=${summary.metrics.staleFrame.staleObservationsRejected} outOfOrderDropped=${summary.metrics.staleFrame.outOfOrderFramesDropped} frozenUnconfirmed=${summary.metrics.staleFrame.frozenUnconfirmed} delayedUnconfirmed=${summary.metrics.staleFrame.delayedUnconfirmed}`);
  lines.push(`redlines: ${REDLINE_KEYS.map(key => `${key}=${summary.redlines[key]}`).join(' ')}`);
  if (summary.dualInstance) {
    lines.push(`dualInstance: passed=${summary.dualInstance.passed} checks=${summary.dualInstance.checksPassed}/${summary.dualInstance.checksTotal} misroutedInputs=${summary.dualInstance.redlines.misroutedInputs} foreignSessionInputs=${summary.dualInstance.redlines.foreignSessionInputs}`);
  }
  lines.push(`valid=${summary.valid} allPassed=${summary.allPassed} exitCode=${summary.exitCode}`);
  if (outPath) lines.push(`evidence written: ${outPath}`);
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`error: ${error.message}`);
    console.error('usage: node scripts/okr-remote-adapter-baseline.mjs [--json] [--out <path>]');
    return 2;
  }
  if (options.help) {
    console.log('usage: node scripts/okr-remote-adapter-baseline.mjs [--json] [--out <path>]');
    return 0;
  }
  const document = await runRemoteBaseline();
  const outcome = classifyOutcome(document);
  if (options.out) {
    await mkdir(path.dirname(path.resolve(options.out)), { recursive: true });
    await writeFile(options.out, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  }
  if (options.json) {
    console.log(JSON.stringify(document, null, 2));
  } else {
    console.log(formatHumanSummary(document, options.out));
  }
  return outcome.exitCode;
}

const isMain = (() => {
  try {
    return path.resolve(process.argv[1] || '') === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error(error?.stack || String(error));
    process.exitCode = 1;
  });
}
