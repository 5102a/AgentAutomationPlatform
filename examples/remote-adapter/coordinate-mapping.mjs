/**
 * Coordinate mapping contract for synthetic remote-stream adapters (AAP KR1.8).
 *
 * Chain (device -> viewport):
 *   1. crop region `crop` inside the remote device screen
 *   2. rotation 0 | 90 | 180 | 270 clockwise around the crop rectangle
 *   3. uniform contain scale inside `viewport`, centered (letterbox bars)
 *
 * Inverse chain (viewport -> device):
 *   1. reject points outside the viewport (`POINT_OUTSIDE_VIEWPORT`)
 *   2. reject points in letterbox bars (`POINT_IN_LETTERBOX`)
 *   3. invert scale, rotation and crop offset
 *
 * Pure module: no I/O, no clock, no randomness.
 */

export const ROTATIONS = Object.freeze([0, 90, 180, 270]);

const EPS = 1e-9;

export class CoordinateMappingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CoordinateMappingError';
    this.code = code;
  }
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function checkSize(size, code, label) {
  if (!size || typeof size !== 'object' || !finiteNumber(size.width) || !finiteNumber(size.height)
      || size.width <= 0 || size.height <= 0) {
    throw new CoordinateMappingError(code, `${label} 必须是宽高为正的有限数`);
  }
}

function rotatedSizeOf(width, height, rotation) {
  return rotation === 90 || rotation === 270
    ? { width: height, height: width }
    : { width, height };
}

function rotateForward(point, size, rotation) {
  switch (rotation) {
    case 0:
      return { x: point.x, y: point.y };
    case 90:
      return { x: size.height - point.y, y: point.x };
    case 180:
      return { x: size.width - point.x, y: size.height - point.y };
    case 270:
      return { x: point.y, y: size.width - point.x };
    default:
      throw new CoordinateMappingError('INVALID_ROTATION', `不支持的旋转角：${rotation}`);
  }
}

function rotateInverse(point, size, rotation) {
  switch (rotation) {
    case 0:
      return { x: point.x, y: point.y };
    case 90:
      return { x: point.y, y: size.height - point.x };
    case 180:
      return { x: size.width - point.x, y: size.height - point.y };
    case 270:
      return { x: size.width - point.y, y: point.x };
    default:
      throw new CoordinateMappingError('INVALID_ROTATION', `不支持的旋转角：${rotation}`);
  }
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

export function createSurfaceTransform(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new CoordinateMappingError('INVALID_TRANSFORM', '变换规格必须是对象');
  }
  checkSize(spec.deviceSize, 'INVALID_DEVICE_SIZE', 'deviceSize');
  const deviceSize = { width: spec.deviceSize.width, height: spec.deviceSize.height };

  const cropInput = spec.crop ?? { x: 0, y: 0, width: deviceSize.width, height: deviceSize.height };
  if (!cropInput || typeof cropInput !== 'object'
      || !finiteNumber(cropInput.x) || !finiteNumber(cropInput.y)
      || !finiteNumber(cropInput.width) || !finiteNumber(cropInput.height)
      || cropInput.width <= 0 || cropInput.height <= 0
      || cropInput.x < -EPS || cropInput.y < -EPS
      || cropInput.x + cropInput.width > deviceSize.width + EPS
      || cropInput.y + cropInput.height > deviceSize.height + EPS) {
    throw new CoordinateMappingError('INVALID_CROP', 'crop 必须位于设备屏幕内且宽高为正');
  }
  const crop = { x: cropInput.x, y: cropInput.y, width: cropInput.width, height: cropInput.height };

  const rotation = spec.rotation ?? 0;
  if (!Number.isInteger(rotation) || !ROTATIONS.includes(rotation)) {
    throw new CoordinateMappingError('INVALID_ROTATION', `rotation 必须是 ${ROTATIONS.join('/')} 之一`);
  }

  checkSize(spec.viewport, 'INVALID_VIEWPORT', 'viewport');
  const viewport = { width: spec.viewport.width, height: spec.viewport.height };

  const rotatedSize = rotatedSizeOf(crop.width, crop.height, rotation);
  const scale = Math.min(viewport.width / rotatedSize.width, viewport.height / rotatedSize.height);
  if (!finiteNumber(scale) || scale <= 0) {
    throw new CoordinateMappingError('INVALID_SCALE', '视口缩放比无效');
  }
  const content = {
    x: (viewport.width - rotatedSize.width * scale) / 2,
    y: (viewport.height - rotatedSize.height * scale) / 2,
    width: rotatedSize.width * scale,
    height: rotatedSize.height * scale,
  };

  return Object.freeze({
    deviceSize: Object.freeze(deviceSize),
    crop: Object.freeze(crop),
    rotation,
    rotatedSize: Object.freeze(rotatedSize),
    viewport: Object.freeze(viewport),
    scale,
    content: Object.freeze(content),
  });
}

export function describeTransform(transform) {
  return {
    deviceSize: { ...transform.deviceSize },
    crop: { ...transform.crop },
    rotation: transform.rotation,
    rotatedSize: { ...transform.rotatedSize },
    viewport: { ...transform.viewport },
    scale: transform.scale,
    content: { ...transform.content },
  };
}

export function deviceToViewport(transform, point) {
  if (!point || typeof point !== 'object' || !finiteNumber(point.x) || !finiteNumber(point.y)) {
    return fail('INVALID_POINT', '设备坐标必须是有限数 x/y');
  }
  const { crop, rotation, scale, content, deviceSize } = transform;
  if (point.x < crop.x - EPS || point.x > crop.x + crop.width + EPS
      || point.y < crop.y - EPS || point.y > crop.y + crop.height + EPS
      || point.x < -EPS || point.y < -EPS
      || point.x > deviceSize.width + EPS || point.y > deviceSize.height + EPS) {
    return fail('POINT_OUTSIDE_CROP', `设备点 (${point.x}, ${point.y}) 不在裁剪区 [${crop.x}, ${crop.y}, ${crop.width}, ${crop.height}] 内`);
  }
  const local = {
    x: clamp(point.x - crop.x, 0, crop.width),
    y: clamp(point.y - crop.y, 0, crop.height),
  };
  const rotated = rotateForward(local, { width: crop.width, height: crop.height }, rotation);
  return {
    ok: true,
    viewport: {
      x: content.x + rotated.x * scale,
      y: content.y + rotated.y * scale,
    },
  };
}

export function viewportToDevice(transform, point) {
  if (!point || typeof point !== 'object' || !finiteNumber(point.x) || !finiteNumber(point.y)) {
    return fail('INVALID_POINT', '视口坐标必须是有限数 x/y');
  }
  const { crop, rotation, scale, content, viewport } = transform;
  if (point.x < -EPS || point.x > viewport.width + EPS
      || point.y < -EPS || point.y > viewport.height + EPS) {
    return fail('POINT_OUTSIDE_VIEWPORT', `视口点 (${point.x}, ${point.y}) 超出视口 ${viewport.width}x${viewport.height}`);
  }
  if (point.x < content.x - EPS || point.x > content.x + content.width + EPS
      || point.y < content.y - EPS || point.y > content.y + content.height + EPS) {
    return fail('POINT_IN_LETTERBOX', `视口点 (${point.x}, ${point.y}) 位于 letterbox 黑边内`);
  }
  const rotated = {
    x: clamp((point.x - content.x) / scale, 0, transform.rotatedSize.width),
    y: clamp((point.y - content.y) / scale, 0, transform.rotatedSize.height),
  };
  const local = rotateInverse(rotated, { width: crop.width, height: crop.height }, rotation);
  const device = {
    x: crop.x + clamp(local.x, 0, crop.width),
    y: crop.y + clamp(local.y, 0, crop.height),
  };
  return {
    ok: true,
    device,
    rounded: {
      x: clamp(Math.round(device.x), Math.ceil(crop.x - EPS), Math.floor(crop.x + crop.width + EPS)),
      y: clamp(Math.round(device.y), Math.ceil(crop.y - EPS), Math.floor(crop.y + crop.height + EPS)),
    },
  };
}
