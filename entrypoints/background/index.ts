import { browser } from 'wxt/browser';
import { onRpc, type RpcSender } from '@/shared/rpc';
import { clearHistory, getHistory, watchChatPorts } from './chat';
import { getAgentSummary, toggleAgentDebug } from './agent';
import { capturePageScreenshot } from './screenshot';
import { transcribeAudio, synthesizeSpeech } from './voice';
import { analyzePage } from './inspect';

export default defineBackground(() => {
  watchChatPorts();

  onRpc(async (request, sender) => {
    switch (request.kind) {
      case 'chat:history':
        return getHistory(requireTab(sender));
      case 'chat:clear':
        await clearHistory(requireTab(sender));
        return true;
      case 'screenshot:capture':
        return { dataUrl: await capturePageScreenshot(requireTab(sender)) };
      case 'voice:transcribe':
        return transcribeAudio(request);
      case 'voice:speak':
        return synthesizeSpeech(request);
      case 'agent:get':
        return getAgentSummary(requireTab(sender));
      case 'agent:debug':
        return toggleAgentDebug(requireTab(sender));
      case 'act:observe':
      case 'act:execute':
        throw new Error('act:* requests are handled by the content script');
      case 'panel:toggle':
        return true;
      case 'inspect:page':
        return analyzePage(request.data);
      case 'options:open':
        await browser.runtime.openOptionsPage();
        return true;
      default: {
        const unreachable: never = request;
        throw new Error(`Unhandled request: ${JSON.stringify(unreachable)}`);
      }
    }
  });

  browser.commands.onCommand.addListener((command) => {
    if (command !== 'toggle-panel') return;
    void togglePanelOnActiveTab();
  });
});

function requireTab(sender: RpcSender): number {
  const tabId = sender.tab?.id;
  if (tabId == null) throw new Error('Request did not come from a tab');
  return tabId;
}

async function togglePanelOnActiveTab(): Promise<void> {
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id == null) return;
  try {
    await browser.tabs.sendMessage(tab.id, { __rpc: true, request: { kind: 'panel:toggle' } });
  } catch (error) {
    console.debug('[browser-agent] no content script to receive toggle:', error);
  }
}
