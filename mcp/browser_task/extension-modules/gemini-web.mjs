({ browser }) => {
  const APP_URL = 'https://gemini.google.com/app';
  const MODEL_ID = 'e6fa609c3fa255c0';
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let taskId = '';

  async function evaluate(taskId, expression) {
    const response = await browser.command(taskId, 'Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (response?.exceptionDetails) {
      throw new Error(`PAGE_EVALUATION_FAILED: ${response.exceptionDetails.text || 'script failed'}`);
    }
    return response?.result?.value;
  }

  async function waitFor(taskId, check, timeoutMs, code) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await sleep(250);
    }
    throw new Error(`${code}: timed out waiting for the Gemini page`);
  }

  async function click(taskId, locator) {
    const point = await evaluate(taskId, `(() => {
      const element = ${locator};
      if (!element) return null;
      element.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = element.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    if (!point) return false;
    await browser.command(taskId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: point.x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    });
    await browser.command(taskId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: point.x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    });
    return true;
  }

  async function dismissOverlay(taskId) {
    await click(taskId, `[...document.querySelectorAll('button')].find(item =>
        (item.textContent || '').includes('不关联内容应用')
        || (item.getAttribute('aria-label') || '').includes('不关联内容应用'))`);
  }

  async function setMode(taskId, mode, reasoningEffort) {
    const chat = mode === 'chat';
    const selectedMode = await evaluate(
      taskId,
      `document.querySelector('gem-segmented-button[data-value="${chat ? '0' : '40'}"] button')?.getAttribute('aria-pressed') === 'true'`,
    );
    const clickedSegment = selectedMode || await click(
      taskId,
      `document.querySelector('gem-segmented-button[data-value="${chat ? '0' : '40'}"] button')`,
    );
    if (!clickedSegment) throw new Error('PAGE_CHANGED: Gemini input mode control was not found');

    if (!await click(taskId, `document.querySelector('button[data-test-id="bard-mode-menu-button"]')`)) {
      throw new Error('PAGE_CHANGED: Gemini mode selector was not found');
    }
    await waitFor(
      taskId,
      () => evaluate(taskId, `!!document.querySelector('gem-menu[data-visible="true"]')`),
      5000,
      'PAGE_CHANGED_MENU',
    );
    const selectedModel = await click(taskId, `document.querySelector('[data-test-id="bard-mode-option-${MODEL_ID}"]')
        || [...document.querySelectorAll('gem-menu-item')].find(node => (node.textContent || '').includes('Neon'))`);
    if (!selectedModel) throw new Error('MODEL_UNAVAILABLE: Neon was not offered');
    await sleep(250);

    if (chat) {
      if (!await click(taskId, `document.querySelector('button[data-test-id="bard-mode-menu-button"]')`)) {
        throw new Error('PAGE_CHANGED: Gemini mode selector was not found');
      }
      await waitFor(
        taskId,
        () => evaluate(taskId, `!!document.querySelector('gem-menu[data-visible="true"]')`),
        5000,
        'PAGE_CHANGED_THINKING_MENU',
      );
      const openedThinking = await click(
        taskId,
        `[...document.querySelectorAll('gem-menu-item')]
          .find(node => (node.textContent || '').includes('思考等级'))`,
      );
      if (!openedThinking) throw new Error('PAGE_CHANGED: Gemini thinking-level control was not found');
      await waitFor(
        taskId,
        () => evaluate(taskId, `[...document.querySelectorAll('gem-menu[data-visible="true"]')]
          .some(menu => (menu.textContent || '').includes('快速、高效'))`),
        5000,
        'PAGE_CHANGED_THINKING_MENU',
      );
      const selectedEffort = await click(
        taskId,
        `[...document.querySelectorAll('gem-menu[data-visible="true"] gem-menu-item')]
          .find(node => (node.innerText || '').trim().startsWith(${JSON.stringify({ low: '低', medium: '中', high: '高' }[reasoningEffort])}))`,
      );
      if (!selectedEffort) throw new Error('REASONING_UNAVAILABLE: requested thinking level was not offered');
    }

    await sleep(250);
    const current = await evaluate(
      taskId,
      `document.querySelector('button[data-test-id="bard-mode-menu-button"]')?.getAttribute('aria-label') || ''`,
    );
    const modePressed = await evaluate(
      taskId,
      `document.querySelector('gem-segmented-button[data-value="${chat ? '0' : '40'}"] button')?.getAttribute('aria-pressed') || ''`,
    );
    if (!String(current).includes('Neon') || modePressed !== 'true') {
      throw new Error('PAGE_CHANGED: Gemini did not apply the requested mode');
    }
  }

  async function modeApplied(taskId, mode, reasoningEffort) {
    const state = await evaluate(taskId, `(() => ({
      label: document.querySelector('button[data-test-id="bard-mode-menu-button"]')?.getAttribute('aria-label') || '',
      mode: document.querySelector('gem-segmented-button[data-value="${mode === 'chat' ? '0' : '40'}"] button')?.getAttribute('aria-pressed')
    }))()`);
    const effort = { low: '低', medium: '中', high: '高' }[reasoningEffort];
    return String(state?.label).includes('Neon')
      && state?.mode === 'true'
      && (mode === 'task' || String(state.label).includes(effort));
  }

  async function sendPrompt(taskId, prompt) {
    const focused = await evaluate(taskId, `(() => {
      const editor = document.querySelector('rich-textarea .ql-editor[contenteditable="true"]');
      if (!editor) return false;
      editor.focus();
      editor.click();
      return true;
    })()`);
    if (!focused) throw new Error('PAGE_CHANGED: Gemini prompt editor was not found');
    await browser.command(taskId, 'Input.insertText', { text: prompt });
    const typed = await evaluate(
      taskId,
      `(document.querySelector('rich-textarea .ql-editor[contenteditable="true"]')?.innerText || '').trim().length > 0`,
    );
    if (!typed) throw new Error('SEND_FAILED: Gemini did not accept the prompt text');

    const clicked = await click(taskId, `[...document.querySelectorAll('button')].find(item => {
        if (item.disabled) return false;
        const label = item.getAttribute('aria-label') || '';
        return label === '发送' || label === 'Send'
          || item.getAttribute('data-test-id') === 'send-button'
          || item.classList.contains('send-button');
      })`);
    if (!clicked) {
      await browser.command(taskId, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await browser.command(taskId, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    }
  }

  async function waitForReply(taskId, baseline, timeoutMs) {
    const started = Date.now();
    const deadline = Date.now() + timeoutMs;
    let previous = '';
    let stableSince = 0;
    let firstTextMs = 0;
    let uiCompleteMs = 0;
    while (Date.now() < deadline) {
      const state = await evaluate(taskId, `(() => {
        const responses = [...document.querySelectorAll('model-response')];
        const latest = responses.at(-1);
        const stop = [...document.querySelectorAll('button')]
          .some(button => (button.getAttribute('aria-label') || '').includes('停止回答'));
        const pending = !!document.querySelector('.pending-request');
        const text = latest?.querySelector('.model-response-text, message-content')?.innerText?.trim() || '';
        return {
          count: responses.length,
          text,
          complete: !!latest && !stop && !pending
            && !/generating|streaming/i.test(latest.className || '')
        };
      })()`);
      if (state?.count > baseline && state.text) {
        if (!firstTextMs) firstTextMs = Date.now() - started;
        if (state.complete && !uiCompleteMs) uiCompleteMs = Date.now() - started;
        if (state.complete && state.text === previous) {
          if (Date.now() - stableSince >= 1000) {
            return { text: state.text, firstTextMs, uiCompleteMs, stableMs: Date.now() - started };
          }
        } else {
          previous = state.text;
          stableSince = Date.now();
        }
      }
      await sleep(500);
    }
    throw new Error('TIMEOUT: Gemini reply did not complete');
  }

  async function ensurePage() {
    if (taskId) {
      try {
        const url = await evaluate(taskId, 'location.href');
        if (!String(url).startsWith('https://gemini.google.com/')) throw new Error('stale tab');
        if (new URL(url).pathname !== '/app') {
          const reset = await click(taskId, `[...document.querySelectorAll('button, a')]
            .find(node => /发起新对话|新对话|New chat/i.test(
              node.getAttribute('aria-label') || node.textContent || ''
            ))`);
          if (reset) {
            try {
              await waitFor(
                taskId,
                () => evaluate(taskId, `location.pathname === '/app' && !document.querySelector('model-response')`),
                5000,
                'NEW_CHAT_TIMEOUT',
              );
              return { taskId, reused: true, resetViaUi: true };
            } catch {}
          }
          await browser.command(taskId, 'Page.navigate', { url: APP_URL });
          return { taskId, reused: true, resetViaUi: false };
        }
        return { taskId, reused: true, resetViaUi: false };
      } catch {
        await browser.close(taskId).catch(() => {});
        taskId = '';
      }
    }
    const task = await browser.open({ url: APP_URL });
    taskId = task.taskId;
    return { taskId, reused: false, resetViaUi: false };
  }

  async function complete(input = {}) {
    const prompt = String(input.prompt || '').trim();
    if (!prompt) throw new Error('INVALID_ARGUMENT: prompt is required');
    if (String(input.model || 'neon').toLowerCase() !== 'neon') {
      throw new Error('MODEL_UNAVAILABLE: only Neon is supported');
    }
    const mode = input.mode || 'chat';
    if (mode !== 'chat' && mode !== 'task') {
      throw new Error('INVALID_ARGUMENT: mode must be chat or task');
    }
    const reasoningEffort = input.reasoningEffort || 'high';
    if (!['low', 'medium', 'high'].includes(reasoningEffort)) {
      throw new Error('INVALID_ARGUMENT: reasoningEffort must be low, medium or high');
    }
    const timeoutMs = Math.min(180000, Math.max(30000, Number(input.timeoutMs) || 120000));

    const started = Date.now();
    let stageStarted = started;
    const timings = {};
    const mark = name => {
      const now = Date.now();
      timings[name] = now - stageStarted;
      stageStarted = now;
    };

    const task = await ensurePage();
    mark(task.reused ? 'reuseTab' : 'openTab');
    await waitFor(
      task.taskId,
      () => evaluate(task.taskId, `!!document.querySelector('rich-textarea .ql-editor[contenteditable="true"]')`),
      30000,
      'AUTH_REQUIRED',
    );
    mark('pageReady');
    await dismissOverlay(task.taskId);
    await waitFor(
      task.taskId,
      () => evaluate(task.taskId, `!!document.querySelector('gem-segmented-button button')`),
      10000,
      'PAGE_CHANGED_SEGMENT',
    );
    await waitFor(
      task.taskId,
      () => evaluate(task.taskId, `!!document.querySelector('button[data-test-id="bard-mode-menu-button"]')`),
      20000,
      'PAGE_CHANGED_MODE_BUTTON',
    );
    mark('controlsReady');
    const modeReused = await modeApplied(task.taskId, mode, reasoningEffort);
    if (!modeReused) await setMode(task.taskId, mode, reasoningEffort);
    mark('setMode');
    const baseline = await evaluate(task.taskId, `document.querySelectorAll('model-response').length`);
    mark('baseline');
    await sendPrompt(task.taskId, prompt);
    mark('send');
    const reply = await waitForReply(task.taskId, Number(baseline) || 0, timeoutMs);
    mark('reply');
    const sessionId = await evaluate(
      task.taskId,
      `location.pathname.match(/\\/app\\/([^/?]+)/)?.[1] || ''`,
    );
    mark('session');
    return {
      text: reply.text,
      sessionId: String(sessionId || ''),
      model: 'neon',
      mode,
      reasoningEffort: mode === 'chat' ? reasoningEffort : '',
      usage: { input_tokens: 0, output_tokens: 0 },
      timings: {
        total: Date.now() - started,
        reusedTab: task.reused,
        resetViaUi: task.resetViaUi,
        modeReused,
        replyFirstText: reply.firstTextMs,
        replyUiComplete: reply.uiCompleteMs,
        replyStable: reply.stableMs,
        ...timings,
      },
    };
  }

  return { complete };
}
