// This script is strictly read-only: never let the Claude adapter schedule automatic turn resumption.
process.env.AGENT_MOBILE_DISABLE_AUTO_RESUME = '1';

import { AntigravityAdapter } from '../bridge/src/adapters/antigravity.js';
import { ClaudeDesktopAdapter } from '../bridge/src/adapters/claude.js';
import { CodexAdapter } from '../bridge/src/adapters/codex.js';
import { loadBridgeConfig } from '../bridge/src/config.js';

async function main() {
  const cfg = loadBridgeConfig();
  const adapters = [
    new AntigravityAdapter(),
    new ClaudeDesktopAdapter(),
    new CodexAdapter(cfg.codexWsUrl),
  ];

  const noop = { onSessionUpdated: () => {}, onSnapshotDirty: () => {} };

  for (const adapter of adapters) {
    console.log(`\n========== ${adapter.agent.toUpperCase()} ==========`);
    await adapter.start(noop);
    const caps = await adapter.getCapabilities();
    console.log('Available:', caps.available, '|', caps.statusDetail);
    console.log(
      'Capabilities:',
      JSON.stringify({
        create: caps.canCreateSession,
        send: caps.canSendMessage,
        switchModel: caps.canSwitchModel,
        cancel: caps.canCancelTurn,
        images: caps.canAttachImages,
      })
    );
    console.log(`Models (${caps.models.length}):`, caps.models.slice(0, 5).map((m) => `${m.label}${m.tier ? ` (${m.tier})` : ''}`));
    console.log(`Projects (${caps.projects.length}):`, caps.projects.slice(0, 5).map((p) => p.name));
    console.log(`Quotas (${caps.quotas.length}):`, caps.quotas.map((q) => `${q.group}/${q.label}: ${Math.round(q.remainingFraction * 100)}%`));

    const sessions = await adapter.listSessions();
    console.log(`Sessions (${sessions.length}):`);
    for (const s of sessions.slice(0, 3)) {
      console.log(`  - [${s.status}] ${s.title} (${s.projectName || 'no-proj'}) updated=${new Date(s.updatedAt).toISOString()}`);
    }
    if (sessions[0]) {
      const detail = await adapter.getSessionDetail(sessions[0].nativeId);
      console.log(
        `Detail [${sessions[0].title}]: totalMessages=${detail.totalMessages}, hasMoreBefore=${detail.hasMoreBefore}, ctx=${
          detail.contextWindow ? `${detail.contextWindow.usedTokens}/${detail.contextWindow.maxTokens}` : 'n/a'
        }`
      );
      const roleCounts = detail.messages.reduce(
        (acc, m) => {
          acc[m.role] = (acc[m.role] || 0) + 1;
          return acc;
        },
        {}
      );
      console.log('  Message roles:', roleCounts);
    }
    await adapter.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
