// The paired session can outlive a single browser_task, including its emulation state.
const viewports = new WeakMap();
export function currentViewport(page) { return viewports.get(page); }

function metrics(v) {
  const landscape = v.width > v.height;
  return {
    width: v.width, height: v.height, mobile: !!v.mobile, deviceScaleFactor: v.deviceScaleFactor ?? 1,
    ...(v.mobile && { screenWidth: v.width, screenHeight: v.height,
      screenOrientation: { type: landscape ? 'landscapePrimary' : 'portraitPrimary', angle: landscape ? 90 : 0 } }),
  };
}

export function isolatedPhone(platform, version) {
  const ios = platform === 'ios';
  const major = String(version || '').match(/\d+/)?.[0] || '125';
  return {
    userAgent: ios
      ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
      : 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + major + '.0.0.0 Mobile Safari/537.36',
    platform: ios ? 'iPhone' : 'Linux armv8l',
    userAgentMetadata: { platform: ios ? 'iOS' : 'Android', platformVersion: ios ? '17.5.0' : '14.0.0',
      architecture: 'arm', model: ios ? 'iPhone' : 'Pixel 8', mobile: true,
      brands: ios ? [] : [{ brand: 'Chromium', version: major }] },
  };
}

export async function applyViewport(page, viewport, { isolated = false } = {}) {
  const prior = currentViewport(page);
  const next = viewport && !viewport.reset ? { ...viewport, deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
    ...(viewport.mobile && { mobilePlatform: viewport.mobilePlatform ?? 'android' }) } : undefined;
  if (next?.mobilePlatform && !next.mobile) throw Error('mobilePlatform requires mobile:true');
  const send = (method, params) => page.sendCDP('Emulation.' + method, params);
  const change = async (v, restorePhone) => {
    if (v) await send('setDeviceMetricsOverride', metrics(v));
    else await send('clearDeviceMetricsOverride', {});
    if (v?.mobile || restorePhone) {
      await send('setTouchEmulationEnabled', v?.mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
      if (isolated) {
        const ua = v?.mobile ? await page.evaluate(() => navigator.userAgent) : '';
        await send('setUserAgentOverride', v?.mobile ? isolatedPhone(v.mobilePlatform, ua.match(/Chrome\/(\d+)/)?.[1]) : {userAgent:''});
      } else {
        await send('setAAPMobilePlatform', { preset: v?.mobile ? v.mobilePlatform : 'reset' });
      }
    }
  };
  try {
    await change(next, prior?.mobile);
  } catch (error) {
    // Restore the whole previous device if the debugger only applied part of the new one.
    try { await change(prior, next?.mobile); }
    catch (rollback) {
      viewports.delete(page);
      throw new AggregateError([error, rollback], 'Device emulation failed and could not be restored. Close the task tab. ' + error.message);
    }
    throw error;
  }
  if (next) viewports.set(page, next);
  else viewports.delete(page);
}
