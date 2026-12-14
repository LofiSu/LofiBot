import { createHistoryController, captureHistoryAnchor, restoreHistoryAnchor } from './history.mjs';
import { createSharedSettings } from './settings.mjs';
import { createComposerDrafts, submitComposerOnEnter } from './drafts.mjs';
import { createWorkspace } from './workspace.mjs';
import { DshLofiAvatars } from './avatars.mjs';
import { BotsRecording, BotsRecordingError, botsAudioBase64 } from './voice-recording.mjs';
// New Bot dialog, Bot row, and group row layouts adapted from stablyai/orca at 16852f2d.
/*
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
/** Mount via the existing ds-super-agent-tab client factory. */
export function createClientUI(React, { transport, host = {} }) {
  const h = React.createElement;
  const settings = createSharedSettings(React, transport, host);
  const completionEvents = new Set();
  const request = (...args) => transport.request(...args);
  const subscribeSpeech = host.speech?.subscribe ?? (() => () => {});
  const readSpeech = host.speech?.getSnapshot ?? (() => null);
  const panel = 'dsh-super-bot';
  const isBotsWindow = host.standalone === true;
  const closeLabel = isBotsWindow ? '关闭 Bots 窗口' : '返回聊天';
  const openBots = () => host.openWorkspace?.();
  const closeBots = () => host.closeWorkspace?.();
  const avatars = {
    initial: '自动生成', leaf: '苔绿', blue: '蓝', red: '红', orange: '橙', moon: '月紫',
    cyan: '青', pink: '粉', spark: '日光', teal: '青绿', coral: '珊瑚', clay: '陶棕', silver: '银', chrome: '铬灰',
  };
  const createAvatarPalette = ['blue', 'cyan', 'teal', 'leaf', 'spark', 'orange', 'coral', 'red', 'pink', 'moon'];
  const runtimePermissions = {
    'ds-agent': '使用本机 ds-agent 的工具与审批配置。',
    codex: '使用 Codex 的只读沙箱，禁止提权审批。',
    claude: '工具调用已禁用。',
    harness: '使用 Harness 的只读权限预设，禁止提权审批。',
  };
  const templates = {
    '项目跟进': '汇总项目进度、待办事项和阻塞，并注明信息来源。',
    '代码审查': '检查用户提供的代码变更，报告回归风险并建议验证步骤。',
    '支持分诊': '整理用户提供的反馈，归纳问题并草拟回复。',
  };


  const avatarPresets = {
    leaf: 'emerald', blue: 'blue', orange: 'tangerine', moon: 'violet', cyan: 'sky',
    pink: 'pink', spark: 'sun', teal: 'mint', coral: 'coral',
  };
  const solidAvatarColours = { red: '#ef3a3f', clay: '#a8672f', silver: '#a3aab3', chrome: '#b3bac4' };
  const chromeSwatch = 'radial-gradient(circle at 34% 28%, #eaeef2 0%, #b3bac4 52%, #69727d 100%)';
  const messageFills = {
    emerald: '#03a35d', sky: '#0096dd', cyan: '#117d96', tangerine: '#e06e00',
    sun: '#b78500', lime: '#537c10', mint: '#00a175', coral: '#f35b4e',
  };

  const avatarCharacters = Object.keys(DshLofiAvatars);
  const avatarInk = {
    blue: '#286ef9', sky: '#04a2ed', cyan: '#1cb7d8', violet: '#894ef0', pink: '#f12b93',
    coral: '#f75e51', tangerine: '#fb7c01', sun: '#e5a915', lime: '#7ac70f', mint: '#26cb96',
    emerald: '#10a760', indigo: '#4744e2',
  };

  const senderInk = { '#286ef9': '#3275f9', '#894ef0': '#935df1', '#a8672f': '#b16c31', '#4744e2': '#756bff' };

  function botAppearance(bot) {
    let seed = 2166136261;
    for (const character of bot.id || bot.name || 'preview') {
      seed = Math.imul(seed ^ character.codePointAt(0), 16777619);
    }
    seed = bot.avatarSeed ?? (seed >>> 0);

    const colors = Object.keys(avatarInk);
    const hue = avatarPresets[bot.avatar] ?? colors[(seed >>> 8) % colors.length];
    const body = avatarCharacters.includes(bot.avatarBody) ? bot.avatarBody : avatarCharacters[seed % avatarCharacters.length];
    const solidColour = solidAvatarColours[bot.avatar];
    if (solidColour) {
      return { body, colour: solidColour, fill: bot.avatar === 'silver' || bot.avatar === 'chrome' ? '#3b3b3b' : solidColour };
    }
    const colour = avatarInk[hue];
    return { body, colour, fill: messageFills[hue] ?? colour };
  }

  function BotAvatar({ bot, working = false, animated = false, size = 36, expression = 'idle', hoverMotion = false, hoverPreview = false, reaction = null, gaze = null }) {
    const { body, colour } = botAppearance(bot);
    const [reducedMotion, setReducedMotion] = React.useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
    const [hovering, setHovering] = React.useState(false);
    const [playing, setPlaying] = React.useState(null);
    const clipSequence = React.useRef(0);
    React.useEffect(() => {
      const preference = matchMedia('(prefers-reduced-motion: reduce)');
      const sync = () => {
        setReducedMotion(preference.matches);
        if (preference.matches) setPlaying(null);
      };
      preference.addEventListener('change', sync);
      sync();
      return () => preference.removeEventListener('change', sync);
    }, []);
    React.useEffect(() => {
      const action = reaction && { greet: 'hello', hop: 'cheer', wiggle: 'startled' }[reaction.kind];
      if (!action || matchMedia('(prefers-reduced-motion: reduce)').matches) {
        setPlaying(null);
        return;
      }
      setPlaying({ action, sequence: ++clipSequence.current });
      const timer = setTimeout(() => setPlaying(null), DshLofiAvatars[body].durations[action]);
      return () => clearTimeout(timer);
    }, [body, reaction]);
    const looking = !reducedMotion && !working && !playing && gaze;
    const state = reducedMotion ? 'still' : working ? 'working' : playing?.action ??
      (hovering || hoverPreview || looking ? 'thinking' : expression === 'happy' ? 'cheer' : animated ? 'idle' : 'still');
    return h('span', {
      className: 'bots-mascot', 'aria-hidden': true, 'data-body': body, 'data-colour': colour, 'data-pixel-state': state,
      style: { position: 'relative', display: 'inline-block', width: size, height: size, flexShrink: 0 },
      onPointerEnter: hoverMotion ? () => setHovering(true) : undefined,
      onPointerLeave: hoverMotion ? () => setHovering(false) : undefined,
    }, h('img', { key: playing?.action === state ? playing.sequence : state, src: DshLofiAvatars[body].assets[state], alt: '', width: size, height: size, draggable: false,
      style: { display: 'block', width: '100%', height: '100%', borderRadius: '24%', imageRendering: 'pixelated', pointerEvents: 'none',
        transform: looking ? 'translate(' + gaze.x + 'px,' + gaze.y + 'px)' : undefined,
        transition: gaze && !reducedMotion ? 'transform 120ms ease-out' : undefined } }));
  }

  function ConversationLoading({ label }) {
    return h('div', { className: 'bots-conversation bots-centered-conversation', 'aria-busy': true },
      h('div', { className: 'bots-loading-mascot', role: 'status' },
        h(BotAvatar, { bot: { id: 'peanut-loading', avatarBody: 'lofi-hitori' }, size: 48, working: true }),
        h('span', null, label)));
  }

  function ConversationError({ message, onRetry }) {
    return h('div', { className: 'bots-conversation bots-centered-conversation' },
      h('section', { className: 'bots-inventory-error' },
        h(BotAvatar, { bot: { id: 'peanut-loading', avatarBody: 'lofi-hitori' }, size: 44 }),
        h('p', { role: 'alert' }, message),
        h('button', { type: 'button', onClick: event => {
          event.currentTarget.closest('.bots-chat-workspace')?.focus({ preventScroll: true });
          onRetry();
        } },
          actionIcon('M4 12a8 8 0 1 1 2.3 5.7M4 12V6m0 6h6'), '重试')));
  }

  function avatarOptions(bot, onChange, inPopover = false, watch) {
    const palette = inPopover || watch ? createAvatarPalette : Object.keys(avatars);
    return h('fieldset', { className: 'bots-avatar-options', 'data-avatar-colours': '', onPointerLeave: watch?.leave, onBlur: watch?.blur },
      h('legend', null, '聊天配色'),
      ...palette.map(value => h('label', { key: value, title: avatars[value], onPointerEnter: watch?.tile },
        h('input', { type: 'radio', name: 'avatar', value, checked: value === (bot.avatar ?? 'initial'),
          'data-bot-avatar-edit': '', 'aria-label': avatars[value], onFocus: watch?.focus, onChange: () => onChange(value) }),
        h('span', { className: 'bots-avatar-swatch', 'aria-hidden': true,
          style: { background: value === 'chrome' ? chromeSwatch : botAppearance({ ...bot, avatar: value }).colour } }, value === 'initial' ? '↻' : null))));
  }

  function avatarShapes(bot, onChange, inPopover = false, watch) {
    const selectedBody = inPopover ? botAppearance(bot).body : bot.avatarBody ?? null;
    return h('fieldset', { className: 'bots-avatar-options bots-avatar-shapes', onPointerLeave: watch?.leave, onBlur: watch?.blur },
      h('legend', null, '像素角色'),
      ...(inPopover || watch ? avatarCharacters : [null, ...avatarCharacters]).map(body => h('label', { key: body ?? 'auto', title: DshLofiAvatars[body]?.name ?? '自动', onPointerEnter: watch?.tile },
        h('input', { type: 'radio', name: 'avatarBody', value: body ?? '', checked: body === selectedBody, 'data-bot-avatar-shape': '',
          'aria-label': DshLofiAvatars[body]?.name ?? '自动', onFocus: watch?.focus, onChange: () => onChange(body) }),
        h(BotAvatar, { bot: { ...bot, avatarBody: body }, size: 36, hoverMotion: true }),
        (watch || inPopover) && body && h('span', { className: 'bots-avatar-outline', 'aria-hidden': true }))));
  }

  function plainPreviewText(text) {
    const escaped = [];
    let out = text.replace(/\r\n?/g, "\n").replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, (_match, char) => {
      escaped.push(char);
      return `${escaped.length - 1}`;
    });
    const code = [];
    const park = (body) => {
      code.push(body.replace(/\uE000(\d+)\uE001/g, (_match, index) => `\\${escaped[Number(index)] ?? ""}`));
      return `${code.length - 1}`;
    };
    out = out.replace(/^[ \t]*((`|~)\2{2,})[^\n]*(?:\n([\s\S]*?))?(?:\n[ \t]*\1\2*[ \t]*(?=\n|$(?![\s\S]))|$(?![\s\S]))/gm, (_block, _fence, _char, body) => `
  ${park(body ?? "")}
  `);
    out = out.replace(/(`+)([^`]*?)\1/g, (_span, _ticks, body) => park(body));
    out = out.replace(/!\[([^\]]*)\]\((?:[^()]|\([^)]*\))*\)/g, "$1");
    out = out.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1");
    out = out.replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, "$1");
    out = out.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
    out = out.replace(/^[ \t]{0,3}\[[^\]]+\]:[ \t]+\S+.*$/gm, "");
    out = out.replace(/<((?:https?|mailto):[^>\s]+)>/gi, "$1");
    out = out.replace(/<br\s*\/?>/gi, " ");
    out = out.replace(/<\/?pasted-text\b[^>]*>/gi, " ");
    out = out.replace(/<\/?(?:b|strong|i|em|u|s|del|ins|mark|code|kbd|sub|sup|small|span|p|div)\b[^>]*>/gi, "");
    out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");
    out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]*$/gm, "");
    out = out.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");
    out = out.replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "");
    out = out.replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/gm, "");
    out = out.replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, "");
    out = out.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_row, cells) => cells.split("|").map((cell) => cell.trim()).filter(Boolean).join(" "));
    out = out.replace(/(\*{1,3}|_{1,3})(?=\S)([\s\S]*?\S)\1(?![\p{L}\p{N}])/gu, (match, marks, inner, offset, whole) => {
      if (marks[0] === "_" && offset > 0 && /[\p{L}\p{N}]/u.test(whole[offset - 1])) return match;
      return inner;
    });
    out = out.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1");
    out = out.replace(/\*\*+|`{3,}|~~/g, "");
    out = out.replace(/\uE002(\d+)\uE003/g, (_match, index) => code[Number(index)] ?? "");
    out = out.replace(/\uE000(\d+)\uE001/g, (_match, index) => escaped[Number(index)] ?? "");
    return out.replace(/\s+/g, " ").trim();
  }

  function renderInline(text) {
    const tokens = /\\[`*~\\]|(?<!\\)(?:`[^`\n]+`|\*\*(?!\s)[^*\n]+(?<!\s)\*\*|(?<!\*)\*(?!\s)[^*\n]+(?<!\s)\*(?!\*)|~~(?!\s)[^~\n]+(?<!\s)~~)/g;
    const nodes = [];
    let cursor = 0;
    for (const match of text.matchAll(tokens)) {
      nodes.push(text.slice(cursor, match.index));
      const token = match[0];
      cursor = match.index + token.length;
      const marker = token[0];
      if (marker === '\\') {
        nodes.push(token.slice(1));
        continue;
      }
      const doubled = token[1] === marker;
      const tag = marker === '`' ? 'code' : marker === '~' ? 'del' : doubled ? 'strong' : 'em';
      const edge = tag === 'code' || tag === 'em' ? 1 : 2;
      const content = token.slice(edge, -edge);
      nodes.push(h(tag, { key: match.index }, ...(tag === 'code' ? [content] : renderInline(content))));
    }
    nodes.push(text.slice(cursor));
    return nodes;
  }

  function renderReplyTable(lines, key) {
    if (lines.length < 2 || lines.some(line => !line.includes('|'))) return null;
    const rows = lines.map(line => line.trim().replace(/^\||(?<!\\)\|$/g, '')
      .split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|')));
    const [header, separator, ...body] = rows;
    if (header.length < 2 || rows.some(row => row.length !== header.length) ||
        separator.some(cell => !/^:?-{3,}:?$/.test(cell))) return null;
    return h('div', { key, className: 'bots-reply-table', tabIndex: 0 },
      h('table', null,
        h('thead', null, h('tr', null,
          ...header.map((cell, index) => h('th', { key: index, scope: 'col' }, ...renderInline(cell))))),
        h('tbody', null, ...body.map((row, index) => h('tr', { key: index },
          ...row.map((cell, column) => h('td', { key: column }, ...renderInline(cell))))))));
  }

  function quoteText(lines) {
    const marker = /^> ?/;
    return lines.every(line => /^>(?: |$)/.test(line))
      ? lines.map(line => line.replace(marker, '')).join('\n')
      : null;
  }

  function renderReplyProse(text, segment) {
    return text.split(/\n\s*\n/).flatMap((block, index) => {
      const key = segment + '-' + index;
      const lines = block.split('\n');
      const headings = [];
      let offset = 0;
      while (offset < lines.length) {
        const heading = /^ {0,3}(#{1,6})\s+(\S.*?)(?:\s+#+)?\s*$/.exec(lines[offset]);
        if (!heading) break;
        const rank = heading[1].length;
        headings.push(h('h' + Math.min(rank + 2, 6), { key: key + '-heading-' + offset, 'data-reply-heading': rank },
          ...renderInline(heading[2])));
        offset++;
      }
      const content = lines.slice(offset);
      if (!content.length) return headings;
      const quote = quoteText(content);
      if (quote !== null) return [...headings, h('blockquote', { key }, ...renderInline(quote))];
      const table = renderReplyTable(content, key);
      if (table) return [...headings, table];
      const numbered = content.map(line => /^(\d+)[.)]\s+(.+)$/.exec(line));
      if (numbered.every(Boolean)) {
        return [...headings, h('ol', { key, start: Number(numbered[0][1]) },
          ...numbered.map((line, item) => h('li', { key: item, value: Number(line[1]) }, ...renderInline(line[2]))))];
      }
      const bullets = content.map(line => /^[-*+]\s+(.+)$/.exec(line));
      if (bullets.every(Boolean)) {
        return [...headings, h('ul', { key }, ...bullets.map((line, item) => h('li', { key: item }, ...renderInline(line[1]))))];
      }
      return [...headings, h('p', { key }, ...renderInline(content.join('\n')))];
    });
  }

  function CodeBlock({ source, language }) {
    const [status, setStatus] = React.useState('');
    async function copy() {
      try {
        await navigator.clipboard.writeText(source);
        setStatus('已复制');
      } catch {
        setStatus('复制失败');
      }
    }
    return h('div', { className: 'bots-code-plate' },
      h('div', { className: 'bots-code-tools' },
        language && h('span', null, language),
        h('button', { type: 'button', 'aria-label': '复制代码', title: '复制代码', onClick: () => void copy() },
          actionIcon('M8 8h11v12H8zM16 4H4v12')),
        status && h('span', { role: 'status' }, status)),
      h('pre', { className: 'bots-code-block', tabIndex: 0 }, h('code', null, source)));
  }

  function renderReply(text) {
    const fences = /^ {0,3}`{3}([\w-]*)[ \t]*\r?\n([\s\S]*?)^ {0,3}`{3}[ \t]*(?=\r?$)/gm;
    const blocks = [];
    let cursor = 0;
    for (const fence of text.matchAll(fences)) {
      const prose = text.slice(cursor, fence.index).trim();
      if (prose) blocks.push(...renderReplyProse(prose, cursor));
      blocks.push(h(CodeBlock, { key: 'code-' + fence.index, language: fence[1], source: fence[2].replace(/\r?\n$/, '') }));
      cursor = fence.index + fence[0].length;
    }
    const tail = text.slice(cursor).trim();
    if (tail) blocks.push(...renderReplyProse(tail, cursor));
    return blocks;
  }

  function PromptBubble({ text }) {
    if (!text?.split('\n').some(line => /^>(?: |$)/.test(line))) {
      return h('p', { className: 'bots-message-user' }, text);
    }
    return h('div', { className: 'bots-message-user bots-message-with-quote' },
      ...text.split(/\n\s*\n/).map((block, index) => {
        const quote = quoteText(block.split('\n'));
        return quote !== null
          ? h('blockquote', { key: index }, quote)
          : h('span', { key: index }, block);
      }));
  }

  function appendReplyQuote(text, draft) {
    const quote = text.trim().split('\n').map(line => '> ' + line).join('\n');
    return [draft.trimEnd(), quote + '\n\n'].filter(Boolean).join('\n\n');
  }

  function ReplyActions({ text, onQuote }) {
    const [copyStatus, setCopyStatus] = React.useState('');
    return h('div', { className: 'bots-reply-actions' },
      h('details', {
        onBlur: event => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        },
        onKeyDown: event => {
          const disclosure = event.currentTarget;
          if (event.key === 'Escape' && disclosure.open) {
            event.preventDefault();
            event.stopPropagation();
            disclosure.open = false;
            disclosure.querySelector('summary')?.focus();
            return;
          }
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          const items = [...disclosure.querySelectorAll('[role=menuitem]')];
          if (!items.length) return;
          event.preventDefault();
          event.stopPropagation();
          disclosure.open = true;
          const index = items.indexOf(event.target);
          const last = items.length - 1;
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
            : event.key === 'ArrowDown' ? (index + 1) % items.length
            : index <= 0 ? last : index - 1;
          items[next].focus();
        },
      },
        h('summary', { 'aria-label': '回复操作', 'aria-haspopup': 'menu', title: '回复操作' }, '⋯'),
        h('div', { className: 'bots-reply-options', role: 'menu', 'aria-label': '回复操作' },
        onQuote && h('button', { type: 'button', role: 'menuitem', onClick: event => {
          event.currentTarget.closest('details').open = false;
          onQuote(text);
        } }, actionIcon('M9 9l-5 5 5 5m-5-5h10a5 5 0 0 0 5-5V5'), '引用回复'),
        h('button', { type: 'button', role: 'menuitem', onClick: async event => {
          const menu = event.currentTarget.closest('details');
          menu.open = false;
          menu.querySelector('summary')?.focus();
          try {
            await navigator.clipboard.writeText(text);
            setCopyStatus('已复制回复');
          } catch {
            setCopyStatus('复制失败');
          }
        } }, actionIcon('M8 8h11v12H8zM16 4H4v12'), '复制回复'))),
      copyStatus && h('span', { className: 'bots-reply-copy-status', role: 'status' }, copyStatus));
  }

  function ReplyBubbles({ text, finishedAt, onQuote }) {
    const blocks = renderReply(text);
    const groups = [];
    let prose = [];
    for (const block of blocks) {
      if (block.type === CodeBlock || block.props?.className === 'bots-reply-table') {
        if (prose.length) groups.push(prose);
        groups.push([block]);
        prose = [];
      } else {
        prose.push(block);
      }
    }
    if (prose.length) groups.push(prose);
    return h('div', { className: 'bots-reply-group' },
      ...groups.map((group, index) => h('div', { className: 'bots-message-reply', key: index }, ...group)),
      finishedAt ? messageTime(new Date(finishedAt)) : null,
      text.trim() && h(ReplyActions, { text, onQuote }));
  }

  function useTimestampPeek(transcript) {
    React.useLayoutEffect(() => {
      const viewport = transcript.current;
      if (!viewport) return;
      let distance = 0;
      let release;
      function peek(event) {
        if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
        const scrollable = event.target.closest?.('.bots-reply-table,.bots-code-block');
        if (scrollable && scrollable.scrollWidth > scrollable.clientWidth) return;
        if (!distance && event.deltaX <= 0) return;
        event.preventDefault();
        distance = Math.max(0, Math.min(82, distance + event.deltaX));
        viewport.setAttribute('data-time-peeking', '');
        viewport.style.setProperty('--bots-time-peek', distance + 'px');
        viewport.style.setProperty('--bots-time-progress', String(distance / 82));
        clearTimeout(release);
        release = setTimeout(() => {
          distance = 0;
          viewport.removeAttribute('data-time-peeking');
          viewport.style.removeProperty('--bots-time-peek');
          viewport.style.removeProperty('--bots-time-progress');
        }, 90);
      }
      viewport.addEventListener('wheel', peek, { passive: false });
      return () => {
        clearTimeout(release);
        viewport.removeEventListener('wheel', peek);
      };
    }, [transcript]);
  }

  function messageTime(date) {
    if (!date || !Number.isFinite(date.getTime())) return null;
    return h('time', { className: 'bots-message-time', dateTime: date.toISOString() },
      date.toLocaleTimeString('zh-CN', { hour: 'numeric', minute: '2-digit', hour12: true }));
  }

  function formatTurnTime(date) {
    const today = new Date();
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    const day = date.toDateString();
    const label = day === today.toDateString() ? '今天'
      : day === yesterday.toDateString() ? '昨天'
      : date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
    return label + ' ' + date.toLocaleTimeString('zh-CN', { hour: 'numeric', minute: '2-digit', hour12: true });
  }

  function startsTimeGroup(date, previous) {
    return !previous || date.toDateString() !== previous.toDateString() || date - previous >= 15 * 60_000;
  }

  function dispatchTime(entry) {
    const created = Date.parse(entry.createdAt);
    if (Number.isFinite(created)) return new Date(created);
    const timestamps = entry.results.map(item => Date.parse(item.body.createdAt)).filter(Number.isFinite);
    return timestamps.length ? new Date(Math.min(...timestamps)) : null;
  }

  const composerDrafts = createComposerDrafts(React, transport, host);
  const { useComposerDraft, DraftRecovery } = composerDrafts;

  function SendGlyph({ sending }) {
    return h('svg', { key: sending ? 'waiting' : 'send', className: 'bots-send-glyph', viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true },
            sending
              ? h('g', { fill: 'none', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' },
                h('circle', { cx: 8, cy: 8, r: 5.5 }), h('path', { d: 'M8 5v3l2 1.5' }))
              : h('path', { fill: 'currentColor', d: 'M8 14.75a.75.75 0 0 1-.75-.75V3.81L4.53 6.53a.75.75 0 0 1-1.06-1.06l4-4a.75.75 0 0 1 1.06 0l4 4a.75.75 0 0 1-1.06 1.06L8.75 3.81V14a.75.75 0 0 1-.75.75' }));
  }

  function Conversation({ bot, onCompleted, onSending, openVoiceSettings, autofocus }) {
    const historyRef = React.useRef(null);
    if (!historyRef.current) historyRef.current = createHistoryController({ botId: bot.id, transport });
    const conversationHistory = historyRef.current;
    const historyState = React.useSyncExternalStore(conversationHistory.subscribe, conversationHistory.getSnapshot);
    const { turns, ready } = historyState;
    const [draft, setDraft, clearSentDraft, draftController] = useComposerDraft('bot:' + bot.id);
    const [sending, setSending] = React.useState(false);
    const [notice, setNotice] = React.useState('');
    const pendingTurn = React.useRef(null);
    const composerInput = React.useRef(null);
    React.useLayoutEffect(() => {
      if (autofocus?.current !== 'bot:' + bot.id) return;
      autofocus.current = null;
      composerInput.current?.focus({ preventScroll: true });
    }, [autofocus, bot.id]);
    const [draggingFile, setDraggingFile] = React.useState(false);
    const importAttachment = useComposerAttachment({ sending, setDraft, setNotice, composerInput });

    function quoteReply(text) {
      const next = appendReplyQuote(text, draft);
      if (next.length > 2400) setNotice('引用与草稿合计不能超过 2400 字符。');
      else {
        setDraft(next);
        setNotice('');
      }
      composerInput.current?.focus();
    }

    const transcript = React.useRef(null);
    useTimestampPeek(transcript);
    const followLatest = React.useRef(true);
    const [awayFromLatest, setAwayFromLatest] = React.useState(false);
    const endpoint = '/api/bots/' + bot.id + '/turns';

    React.useEffect(() => {
      void conversationHistory.loadLatest().catch(() => {});
      return () => conversationHistory.dispose();
    }, [conversationHistory]);
    const liveTurn = turns.some(turn => turn.status === 'running' && !turn.localPending);
    React.useEffect(() => {
      if (sending || liveTurn) conversationHistory.startPolling();
      else conversationHistory.stopPolling();
      return () => conversationHistory.stopPolling();
    }, [conversationHistory, sending, liveTurn]);
    const olderScroll = React.useRef(null);
    React.useLayoutEffect(() => {
      const previous = olderScroll.current;
      const viewport = transcript.current;
      if (previous && viewport) {
        restoreHistoryAnchor(viewport, previous);
        olderScroll.current = null;
      }
    }, [historyState.olderPageVersion]);
    async function loadOlder() {
      const viewport = transcript.current;
      olderScroll.current = captureHistoryAnchor(viewport);
      followLatest.current = false;
      try { await conversationHistory.loadOlder(); } catch { olderScroll.current = null; }
    }

    React.useEffect(() => {
      const viewport = transcript.current;
      if (viewport && followLatest.current) viewport.scrollTop = viewport.scrollHeight;
    }, [turns, sending]);

    async function send(event) {
      event.preventDefault();
      const prompt = draft.trim();
      if (!ready || sending || !prompt) return;
      followLatest.current = true;
      setAwayFromLatest(false);
      setSending(true);
      onSending?.(bot.id, 1);
      setNotice('');
      try {
        const sentDraft = await draftController.prepareSend();
        const savedPrompt = sentDraft.text.trim();
        if (!savedPrompt) return;
        if (pendingTurn.current?.prompt !== savedPrompt) pendingTurn.current = { id: crypto.randomUUID(), prompt: savedPrompt };
        conversationHistory.addPending(pendingTurn.current);
        conversationHistory.startPolling();
        const response = await request(endpoint, {
          method: 'POST',
          body: JSON.stringify(pendingTurn.current),
        });
        if (!response.ok) throw new Error();
        const turn = await response.json();
        conversationHistory.acceptTurn(turn);
        if (turn.status === 'running') {
          setNotice('上一条消息仍在执行。稍后再次发送可查看结果。');
          return;
        }
        if (turn.status === 'completed') {
          onCompleted?.(bot.id, (turn.reply || turn.prompt).slice(0, 180));
          if (!completionEvents.has(turn.id)) { completionEvents.add(turn.id); void settings.controller.completed({ title: bot.name, body: turn.reply || turn.prompt }).catch(settings.controller.reportError); }
        }
        await clearSentDraft(sentDraft);
        pendingTurn.current = null;
      } catch {
        setNotice('未能确认发送结果。再次发送同一条消息可恢复结果。');
      } finally {
        setSending(false);
        onSending?.(bot.id, -1);
      }
    }

    const labels = { running: '执行中', failed: '执行失败', interrupted: '已中断' };
    const { fill } = botAppearance(bot);
    const neutral = bot.avatar === 'silver' || bot.avatar === 'chrome';
    return h('section', {
      className: 'bots-conversation', 'aria-label': bot.name + ' 会话',
      style: {
        '--bot-message-fill': fill,
        '--bot-send-fill': neutral ? '#f5f5f5' : fill,
        '--bot-send-ink': neutral ? '#121212' : '#f5f5f5',
      },
    },
      h('div', { className: 'bots-transcript', ref: transcript, tabIndex: -1, onScroll: event => {
        const viewport = event.currentTarget;
        followLatest.current = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 48;
        setAwayFromLatest(!followLatest.current);
      } },
        h('div', { className: 'bots-history-controls' },
          historyState.hasMore && h('button', { type: 'button', disabled: historyState.loadingOlder, onClick: () => void loadOlder() }, historyState.loadingOlder ? '正在读取更早消息…' : '读取更早消息'),
          h('button', { type: 'button', onClick: () => void conversationHistory.loadLatest().catch(() => {}) }, '刷新会话')),
        ready && turns.length === 0 && !sending && h('p', { className: 'bots-chat-empty' }, '发条消息开始对话'),
        ...turns.flatMap((turn, index) => {
          const stamp = Date.parse(turn.createdAt);
          const previous = Date.parse(turns[index - 1]?.createdAt);
          const day = new Date(stamp);
          const showStamp = Number.isFinite(stamp) && startsTimeGroup(day, Number.isFinite(previous) ? new Date(previous) : null);
          return [
            showStamp && h('time', { key: 'stamp-' + turn.id, className: 'bots-time-stamp', dateTime: turn.createdAt },
              formatTurnTime(day)),
            h('article', { className: 'bots-turn', key: turn.id, 'data-turn-id': turn.id },
              h(PromptBubble, { text: turn.prompt }),
              turn.promptTruncated && h('button', { type: 'button', disabled: historyState.loadingChunks[turn.id + ':prompt'], onClick: () => void conversationHistory.loadRemainder(turn.id, 'prompt').catch(() => {}) }, historyState.loadingChunks[turn.id + ':prompt'] ? '正在读取完整消息…' : '读取完整消息'),
              messageTime(day),
              turn.status === 'running' && h('div', { className: 'bots-mascot-progress', role: 'status' }, h(BotAvatar, { bot, working: !turn.localPending, size: 26 }), h('span', { className: 'bots-working-label' }, turn.localPending ? '等待服务器确认' : '正在生成 · 暂存回复尚未完成')),
              h(ReplyBubbles, { text: turn.reply || (turn.status === 'running' ? turn.preview : '') || labels[turn.status] || '', finishedAt: turn.reply ? turn.finishedAt : null, onQuote: turn.reply && !sending ? quoteReply : null }),
              turn.replyTruncated && h('button', { type: 'button', disabled: historyState.loadingChunks[turn.id + ':reply'], onClick: () => void conversationHistory.loadRemainder(turn.id).catch(() => {}) }, historyState.loadingChunks[turn.id + ':reply'] ? '正在读取完整回复…' : '读取完整回复')),
          ];
        }),
        sending && !turns.some(turn => turn.id === pendingTurn.current?.id) && h('article', { className: 'bots-turn bots-turn-pending' },
          h(PromptBubble, { text: pendingTurn.current?.prompt }),
          h('div', { className: 'bots-mascot-progress', role: 'status' },
            h(BotAvatar, { bot, working: true, size: 26 }), h('span', { className: 'bots-working-label' }, '正在回复')))),
      notice && h('p', { role: 'alert' }, notice),
      historyState.error && h('p', { role: 'alert' }, historyState.error),
      h(DraftRecovery, { controller: draftController }),
      h('form', { className: 'bots-composer', onSubmit: send, 'data-dragging-file': draggingFile || undefined,
        onDragOver: event => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = sending ? 'none' : 'copy';
          if (!sending) setDraggingFile(true);
        },
        onDragLeave: event => {
          if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget)) setDraggingFile(false);
        },
        onDrop: event => {
          const file = event.dataTransfer.files[0];
          if (!file) return;
          event.preventDefault();
          setDraggingFile(false);
          if (!sending) void importAttachment(file);
        },
      },
        h('label', null, '消息', h('textarea', {
          ref: composerInput, required: true, maxLength: 2400, value: sending ? '' : draft, readOnly: sending, placeholder: '给 ' + bot.name + ' 发消息',
          onChange: event => setDraft(event.target.value),
          onKeyDown: event => submitComposerOnEnter(event, ready && !sending && draft.trim()),
        })),
        h('button', { type: 'submit', 'aria-label': sending ? '执行中' : '发送', 'data-sending': sending,
          disabled: !ready || sending || !draft.trim() },
          h(SendGlyph, { sending })),
        h(ComposerAttachment, { sending, importAttachment }),
        h(ComposerVoice, { draft, sending, setDraft, composerInput, openVoiceSettings }),
        awayFromLatest && h('button', { type: 'button', className: 'bots-jump-latest', 'aria-label': '跳到最新消息', onClick: () => {
          followLatest.current = true;
          if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
          setAwayFromLatest(false);
          const focusTarget = composerInput.current?.disabled ? transcript.current : composerInput.current;
          focusTarget?.focus({ preventScroll: true });
        } }, actionIcon('M12 5v14m-6-6 6 6 6-6'))));
  }

  const teamRequests = new Map();

  function useComposerAttachment({ sending, setDraft, setNotice, composerInput }) {
    const isSending = React.useRef(sending);
    isSending.current = sending;

    async function importAttachment(file) {
      if (!file) return;
      try {
        if (file.size > 12_000) throw new Error('文件过长，无法放入消息草稿。');
        const bytes = await file.arrayBuffer();
        let body;
        try {
          body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          throw new Error('请选择 UTF-8 文本文件。');
        }
        if (body.includes('\u0000')) throw new Error('请选择 UTF-8 文本文件。');
        if (isSending.current || !composerInput.current) return;
        setDraft(current => {
          const next = [current.trimEnd(), '[' + file.name + ']\n' + body].filter(Boolean).join('\n\n');
          if (next.length > 2400) throw new Error('草稿与文件内容合计不能超过 2400 字符。');
          return next;
        });
        setNotice('');
        composerInput.current?.focus();
      } catch (error) {
        setNotice(error instanceof Error ? error.message : '无法读取附件。');
      }
    }

    return importAttachment;
  }

  function ComposerVoice({ draft, setDraft, sending, composerInput, openVoiceSettings }) {
    const speech = React.useSyncExternalStore(subscribeSpeech, readSpeech);
    const [phase, setPhase] = React.useState('idle');
    const [pendingText, setPendingText] = React.useState('');
    const [feedback, setFeedback] = React.useState('');
    const active = React.useRef(null);
    const levels = React.useRef(null);
    const catalog = speech?.catalog;
    const provider = catalog?.providers.find(item => item.id === catalog.selection.providerId);
    const ready = ['ready', 'standby', 'waking'].includes(provider?.preparation.phase);

    function release() {
      const run = active.current;
      if (!run) return;
      active.current = null;
      clearTimeout(run.timer);
      run.abort.abort();
      void run.capture.dispose().catch(() => {});
    }

    React.useEffect(() => release, []);
    React.useEffect(() => {
      if (phase !== 'recording' || !levels.current) return;
      const bars = [...levels.current.children];
      const history = bars.map(() => 0);
      const timer = setInterval(() => {
        const amplitude = active.current?.capture.amplitude() ?? 0;
        history.shift();
        history.push(Math.min(1, Math.sqrt(amplitude * 3)));
        bars.forEach((bar, index) => bar.style.setProperty('--level', history[index]));
      }, 80);
      return () => clearInterval(timer);
    }, [phase]);
    React.useEffect(() => {
      if (!active.current || (!sending && speech?.remote === active.current.remote)) return;
      release();
      setPhase('idle');
    }, [sending, speech]);

    function insert(text, originalDraft) {
      let inserted = false;
      setDraft(current => {
        const next = [current.trimEnd(), text].filter(Boolean).join(' ');
        if ((originalDraft !== undefined && current !== originalDraft) || next.length > 2400) return current;
        inserted = true;
        return next;
      });
      if (inserted) composerInput.current?.focus();
      return inserted;
    }

    async function finish(run) {
      if (active.current !== run || run.phase !== 'recording') return;
      clearTimeout(run.timer);
      run.phase = 'transcribing';
      setPhase(run.phase);
      try {
        const audio = await run.capture.stop(run.catalog.maxDurationSeconds);
        if (active.current !== run) return;
        if (audio.byteLength > run.catalog.maxAudioBytes) throw new Error('录音超过转写大小限制。');
        const result = await run.remote.transcribe({
          audioBase64: botsAudioBase64(audio),
          providerId: run.catalog.selection.providerId,
          language: run.catalog.selection.language,
        }, run.abort.signal);
        if (active.current !== run) return;
        if (!result.ok) throw new Error('语音转写失败，请重试。');
        const text = result.value.text.trim();
        if (!text) setFeedback('未识别到语音。');
        else if (!insert(text, run.draft)) setPendingText(text);
      } catch (error) {
        if (active.current === run) {
          if (error instanceof BotsRecordingError && error.kind === 'empty') {
            setFeedback('未录到音频，请检查麦克风后重试。');
          } else if (error instanceof BotsRecordingError || error?.name === 'EncodingError') {
            setFeedback('无法读取录音，请重试。');
          } else {
            setFeedback(error.message);
          }
        }
      } finally {
        if (active.current === run) {
          release();
          setPhase('idle');
        }
      }
    }

    async function start() {
      if (!ready || sending || active.current || pendingText) return;
      const run = { capture: new BotsRecording(() => {}), abort: new AbortController(),
        remote: speech.remote, catalog, draft, phase: 'requesting' };
      active.current = run;
      setFeedback('');
      setPhase(run.phase);
      try {
        await run.capture.start(() => {
          if (active.current !== run) return;
          release();
          setPhase('idle');
          setFeedback('录音已中断。');
        }, catalog.maxDurationSeconds);
        if (active.current !== run) return;
        run.phase = 'recording';
        setPhase(run.phase);
        run.timer = setTimeout(() => void finish(run), catalog.maxDurationSeconds * 1000);
      } catch (error) {
        if (active.current !== run) return;
        release();
        setPhase('idle');
        setFeedback(error.kind === 'permission' ? '请允许使用麦克风。' : '无法开始录音。');
      }
    }

    const canConfigure = Boolean(speech && !ready && openVoiceSettings);
    if (!ready && !canConfigure && phase === 'idle' && !feedback && !pendingText) return null;
    const label = phase === 'recording' ? '停止并转写' : phase === 'idle' ? (canConfigure ? '配置语音输入' : '语音转文字') : '取消录音或转写';
    return h(React.Fragment, null,
      h('button', { className: 'bots-voice-button', type: 'button', 'aria-label': label,
        title: provider?.location === 'host-local' ? label : label + ' · 使用宿主语音服务', disabled: sending || (phase === 'idle' && ((!ready && !canConfigure) || Boolean(pendingText))),
        onClick: () => {
          if (phase === 'idle' && canConfigure) openVoiceSettings();
          else if (phase === 'idle') void start();
          else if (phase === 'recording') void finish(active.current);
          else { release(); setPhase('idle'); }
        } }, actionIcon(phase === 'idle' ? 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 11v1a7 7 0 0 0 14 0v-1m-7 8v3' : 'M7 7h10v10H7z')),
      (phase !== 'idle' || feedback || pendingText) && h('div', { className: 'bots-voice-feedback', 'data-phase': phase },
        h('span', { role: 'status' },
          phase === 'recording' ? '正在录音…' : phase === 'transcribing' ? '正在转写…' : phase === 'requesting' ? '正在开启麦克风…' :
            feedback || (pendingText ? '转写已完成' : '')),
        phase === 'recording' && h(React.Fragment, null,
          h('span', { className: 'bots-voice-levels', 'aria-hidden': true, ref: levels },
            ...Array.from({ length: 12 }, (_, index) => h('span', { key: index }))),
          h('button', { type: 'button', className: 'bots-voice-discard', onClick: () => {
            release();
            setPhase('idle');
            composerInput.current?.focus({ preventScroll: true });
          } }, '取消录音')),
        pendingText && h(React.Fragment, null,
          h('p', null, pendingText),
          h('button', { type: 'button', disabled: sending, onClick: () => {
            if (insert(pendingText)) { setPendingText(''); setFeedback(''); }
            else setFeedback('草稿与转写内容合计不能超过 2400 字符。');
          } }, '加入草稿'),
          h('button', { type: 'button', onClick: () => { setPendingText(''); setFeedback(''); } }, '丢弃'))));
  }

  function ComposerAttachment({ sending, importAttachment }) {
    const attachmentInput = React.useRef(null);
    return h(React.Fragment, null,
        h('details', { className: 'bots-attach-menu',
          onBlur: event => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          },
          onKeyDown: event => {
            if (event.key !== 'Escape' || !event.currentTarget.open) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          },
        },
          h('summary', { className: 'bots-attach', 'aria-label': '添加附件', title: '添加附件',
            'aria-disabled': sending || undefined, onClick: event => { if (sending) event.preventDefault(); } }, PlusGlyph()),
          h('div', { className: 'bots-attach-options' },
            h('button', { type: 'button', disabled: sending, onClick: event => {
              const disclosure = event.currentTarget.closest('details');
              disclosure.open = false;
              disclosure.querySelector('summary')?.focus();
              attachmentInput.current?.click();
            } }, actionIcon('M5 3h9l5 5v13H5zM14 3v5h5'), '添加文本文件'))),
        h('input', { type: 'file', hidden: true, ref: attachmentInput,
          accept: '.txt,.md,.csv,.json,.log,text/plain,text/markdown,text/csv,application/json',
          onChange: event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            void importAttachment(file);
          } }));
  }

  function TeamDispatch({ team, members, onUpdated, onSending, openVoiceSettings, autofocus }) {
    const [draft, setDraft, clearSentDraft, draftController] = useComposerDraft('team:' + team.id);
    const [running, setRunning] = React.useState(false);
    const [activeTask, setActiveTask] = React.useState(null);
    const activeId = activeTask?.id;
    const [resumedTask, setResumedTask] = React.useState(() => teamRequests.get(team.id) ?? null);
    const [cancelling, setCancelling] = React.useState(false);
    const [cancelRequestedId, setCancelRequestedId] = React.useState(() => resumedTask?.cancelRequested ? resumedTask.id : null);
    const [history, setHistory] = React.useState([]);
    const [notice, setNotice] = React.useState('');
    const pending = React.useRef(null);
    const endpoint = '/api/bots/teams/' + team.id + '/dispatch';
    const recoveredDispatch = history.find(entry => entry.active || entry.results.some(item => item.body.status === 'running'));
    const busy = running || Boolean(resumedTask || recoveredDispatch);
    const composerInput = React.useRef(null);
    React.useLayoutEffect(() => {
      if (autofocus?.current !== 'team:' + team.id) return;
      autofocus.current = null;
      composerInput.current?.focus({ preventScroll: true });
    }, [autofocus, team.id]);
    const importAttachment = useComposerAttachment({ sending: busy, setDraft, setNotice, composerInput });
    const cancellableId = activeId ?? resumedTask?.id ?? recoveredDispatch?.id;
    const stopping = cancelling || Boolean(cancellableId && cancelRequestedId === cancellableId);
    const canRefresh = busy;


    React.useEffect(() => {
      const controller = new AbortController();
      void (async () => {
        try {
          const response = await request(endpoint, { signal: controller.signal });
          if (!response.ok) throw new Error();
          const { dispatches } = await response.json();
          if (!controller.signal.aborted) {
            setHistory(current => [...current, ...dispatches.filter(entry => !current.some(item => item.id === entry.id))].slice(0, 20));
          }
        } catch {
          if (!controller.signal.aborted) setNotice('无法读取派工历史。');
        }
      })();
      return () => controller.abort();
    }, [endpoint]);

    React.useEffect(() => {
      if (!canRefresh) return undefined;
      const controller = new AbortController();
      let nextPoll;
      async function poll() {
        try {
          const response = await request(endpoint, { signal: controller.signal });
          if (!response.ok) throw new Error();
          const { dispatches } = await response.json();
          if (!controller.signal.aborted && (!activeId || teamRequests.get(team.id)?.id === activeId)) {
            setHistory(dispatches);
            if (activeId) return;
            const resumed = teamRequests.get(team.id) ?? null;
            setResumedTask(resumed);
            if (resumed?.cancelRequested) setCancelRequestedId(resumed.id);
            if (!resumed && !dispatches.some(entry => entry.active || entry.results.some(item => item.body.status === 'running'))) onUpdated?.();
          }
        } catch {
          if (!controller.signal.aborted) setNotice('无法刷新派工状态。');
        } finally {
          if (!controller.signal.aborted) nextPoll = setTimeout(poll, 1500);
        }
      }
      nextPoll = setTimeout(poll, 1500);
      return () => {
        controller.abort();
        clearTimeout(nextPoll);
      };
    }, [endpoint, canRefresh, team.id, activeId]);

    const preparingDraft = React.useRef(false);
    async function submit(event) {
      event.preventDefault();
      if (busy || preparingDraft.current || !draft.trim()) return;
      preparingDraft.current = true;
      try {
        const sentDraft = await draftController.prepareSend();
        const prompt = sentDraft.text.trim();
        if (!prompt) return;
        if (pending.current?.prompt !== prompt) pending.current = { prompt, id: crypto.randomUUID() };
        followLatest.current = true;
        setAwayFromLatest(false);
        await dispatch(pending.current, sentDraft);
      } catch (error) {
        setNotice(error.message || '无法保存草稿。');
      } finally { preparingDraft.current = false; }
    }

    async function dispatch(task, sentDraft) {
      if (busy) return;
      setCancelRequestedId(null);
      teamRequests.set(team.id, { ...task });
      onSending?.(team.id, 1);
      setActiveTask(task);
      setRunning(true);
      setNotice('');
      try {
        const response = await request(endpoint, {
          method: 'POST', body: JSON.stringify(task),
        });
        if (!response.ok) throw new Error();
        const data = await response.json();
        const entry = { ...task, results: data.results };
        onUpdated?.(data.results.some(item => item.body.status === 'completed'));
        setHistory(current => [entry, ...current.filter(item => item.id !== entry.id)].slice(0, 20));
        if (data.results.every(item => item.body.status === 'completed')) {
          if (!completionEvents.has(task.id)) { completionEvents.add(task.id); void settings.controller.completed({ title: team.name, body: 'Team dispatch completed.' }).catch(settings.controller.reportError); }
          if (sentDraft !== undefined) await clearSentDraft(sentDraft);
          if (pending.current?.id === task.id) pending.current = null;
        }
      } catch {
        setNotice('无法确认派工结果。保留原任务文字重试可沿用本次请求。');
      } finally {
        teamRequests.delete(team.id);
        onSending?.(team.id, -1);
        setActiveTask(null);
        setRunning(false);
      }
    }

    async function cancelDispatch(id) {
      if (cancelling || (id === cancellableId && id === cancelRequestedId)) return;
      setCancelling(true);
      setNotice('');
      try {
        const response = await request(endpoint + '/' + id + '/cancel', { method: 'POST', body: '{}' });
        if (!response.ok) throw new Error();
        if (id === cancellableId) {
          const current = teamRequests.get(team.id);
          if (current?.id === id) current.cancelRequested = true;
          setCancelRequestedId(id);
        }
        if (running) {
          setNotice('已请求中止，等待执行端确认。');
          return;
        }
        const historyResponse = await request(endpoint);
        if (!historyResponse.ok) throw new Error();
        setHistory((await historyResponse.json()).dispatches);
      } catch {
        setNotice('无法确认取消结果，请重新打开团队查看。');
      } finally {
        setCancelling(false);
      }
    }

    const transcript = React.useRef(null);
    useTimestampPeek(transcript);
    const followLatest = React.useRef(true);
    const [awayFromLatest, setAwayFromLatest] = React.useState(false);
    React.useLayoutEffect(() => {
      if (followLatest.current && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
    }, [history, busy]);
    function quoteTeamReply(name, text) {
      const next = appendReplyQuote(name + '\n' + text, draft);
      if (next.length > 2400) setNotice('引用与草稿合计不能超过 2400 字符。');
      else {
        setDraft(next);
        setNotice('');
      }
      composerInput.current?.focus();
    }

    const currentTask = activeTask ?? resumedTask;
    const pendingEntry = currentTask && !history.some(entry => entry.id === currentTask.id)
      ? { ...currentTask, active: true, results: [] }
      : null;
    const displayedHistory = pendingEntry ? [pendingEntry, ...history] : history;

    return h('div', { className: 'bots-conversation bots-team-conversation' },
      h('div', { className: 'bots-transcript', ref: transcript, tabIndex: -1, 'aria-label': '团队派工历史',
        onScroll: event => {
          const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
          followLatest.current = scrollHeight - clientHeight - scrollTop <= 48;
          setAwayFromLatest(!followLatest.current);
        } },
        ...displayedHistory.slice().reverse().map((entry, index, ordered) => {
          const entryRunning = entry.active || entry.id === activeId;
          const canRetry = !entryRunning && entry.results.some(item => item.body.status === 'not-started' || item.status === 503 || item.status === 409);
          const stamp = dispatchTime(entry);
          const previous = index > 0 ? dispatchTime(ordered[index - 1]) : null;
          return h('article', { key: entry.id, className: 'bots-turn bots-team-turn' },
            stamp && startsTimeGroup(stamp, previous) && h('time', { className: 'bots-time-stamp', dateTime: stamp.toISOString() }, formatTurnTime(stamp)),
            h(PromptBubble, { text: entry.prompt }), messageTime(stamp),
            ...entry.results.filter(item => !entryRunning || !['running', 'not-started'].includes(item.body.status)).map(item => {
              const bot = members.find(profile => profile.id === item.botId);
              const reply = item.body.reply || item.body.error ||
                ({ failed: '执行失败', interrupted: '已中断', running: '执行中', 'not-started': '尚未执行', cancelled: '已取消' })[item.body.status] || '';
              const ink = bot && botAppearance(bot).colour;
              return h('div', { key: item.botId, className: 'bots-team-reply' },
                h('div', { className: 'bots-team-reply-author', style: ink && { '--bots-sender-ink': senderInk[ink] ?? ink } },
                  bot && h(BotAvatar, { bot, size: 16 }), h('strong', null, bot?.name ?? item.botId)),
                h(ReplyBubbles, { text: reply, finishedAt: item.body.reply ? item.body.finishedAt : null,
                  onQuote: item.body.reply && !busy ? text => quoteTeamReply(bot?.name ?? item.botId, text) : null }));
            }),
            canRetry && h('div', { className: 'bots-team-turn-actions' },
              h('button', { type: 'button', disabled: running || cancelling, onClick: () => void dispatch({ id: entry.id, prompt: entry.prompt }) }, '重试未启动成员'),
              h('button', { type: 'button', disabled: running || cancelling, onClick: () => void cancelDispatch(entry.id) }, '取消待执行成员')));
        }),
        busy && h('article', { key: 'team-working-status', className: 'bots-turn bots-turn-pending' },
          h(TeamWorkingStatus, { team, members, dispatch: activeId ? history.find(entry => entry.id === activeId) : recoveredDispatch }))),
      notice && h('p', { role: 'alert' }, notice),
      h(DraftRecovery, { controller: draftController }),
      h('form', { className: 'bots-composer', onSubmit: submit },
        h('label', null, h('textarea', { name: 'task', ref: composerInput, 'aria-label': '团队任务', rows: 1, required: true, maxLength: 2400, disabled: busy,
          placeholder: '给 ' + team.name + ' 发消息', value: draft, onChange: event => setDraft(event.target.value),
          onKeyDown: event => submitComposerOnEnter(event, !busy && event.currentTarget.value.trim()) })),
        h(ComposerAttachment, { sending: busy, importAttachment }),
        h(ComposerVoice, { draft, sending: busy, setDraft, composerInput, openVoiceSettings }),
        cancellableId ? h('button', { type: 'button', className: 'bots-team-stop',
          'aria-label': stopping ? '正在中止派工' : '请求中止派工',
          title: stopping ? '正在中止派工' : '请求中止派工', disabled: stopping,
          onClick: () => void cancelDispatch(cancellableId) },
          h('span', { 'aria-hidden': true }))
          : h('button', { type: 'submit', 'aria-label': busy ? '派工中' : '发给团队', 'data-sending': busy,
            disabled: busy || cancelling || !draft.trim() }, h(SendGlyph, { sending: busy })),
        awayFromLatest && h('button', { type: 'button', className: 'bots-jump-latest', 'aria-label': '跳到最新消息', onClick: () => {
          followLatest.current = true;
          if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
          setAwayFromLatest(false);
          const focusTarget = composerInput.current?.disabled ? transcript.current : composerInput.current;
          focusTarget?.focus({ preventScroll: true });
        } }, actionIcon('M12 5v14m-6-6 6 6 6-6'))));
  }

  function TeamWorkingStatus({ team, members, dispatch }) {
    const runningIds = dispatch?.results.filter(item => item.body.status === 'running').map(item => item.botId) ?? [];
    const known = runningIds.length > 0;
    const ids = dispatch ? runningIds : team.botIds;
    const faces = ids.map(id => members.find(bot => bot.id === id)).filter(Boolean);
    const size = faces.length > 1 ? 22 : 28;
    const names = faces.map(bot => bot.name);
    const label = !known || names.length === 0 ? '正在派工…' :
      names.length > 3 ? '多个 Bot 正在工作…' :
      new Intl.ListFormat('zh-CN').format(names) + '正在工作…';
    return h('div', { role: 'status', className: 'bots-mascot-progress' },
      faces.length > 0 && h('span', { className: 'bots-working-faces', 'aria-hidden': true },
        ...faces.slice(0, 3).map(bot => h(BotAvatar, { key: bot.id, bot, size, working: true })),
        faces.length > 3 && h('span', { className: 'bots-working-overflow' }, '+' + (faces.length - 3))),
      h('span', { className: 'bots-working-label', title: label }, label));
  }

  function TeamFaces({ members, frame = 40, working = false, hoverPreview = false }) {
    const faces = members.slice(0, 4);
    const size = faces.length <= 1 ? frame : frame * (faces.length === 2 ? 2 / 3 : 5 / 9);
    const step = frame - size;
    const offsets = [
      [],
      [[0, 0]],
      [[0, 0], [step, step]],
      [[step / 2, 0], [0, step], [step, step]],
      [[0, 0], [step, 0], [0, step], [step, step]],
    ][faces.length];
    return h('span', { className: 'bots-team-faces', 'aria-hidden': true, style: { width: frame, height: frame } },
      faces.length === 0 && h('span', { className: 'bots-team-fallback' },
        actionIcon('M16 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m19 0v-2a4 4 0 0 0-3-3.9M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0m4-3.9a4 4 0 0 1 0 7.8')),
      ...faces.map((bot, index) => {
        const [left, top] = offsets[index];
        return h('span', { key: bot.id, style: { left, top } },
          h(BotAvatar, { bot, size, working, hoverPreview }));
      }));
  }

  function RailTeams({ profiles, query, hasBotMatches, activeTeam, unreadTeams, sendingCounts, revision, onOpen, onRowsChanged }) {
    const [teams, setTeams] = React.useState(null);
    const [teamsUnavailable, setTeamsUnavailable] = React.useState(false);
    const [hoveredTeam, setHoveredTeam] = React.useState(null);
    React.useEffect(() => {
      let active = true;
      void (async () => {
        try {
          const response = await request('/api/bots/teams?preview=1');
          if (!response.ok) throw new Error();
          const result = await response.json();
          if (!Array.isArray(result.teams)) throw new Error();
          if (active) {
            setTeams(result.teams);
            setTeamsUnavailable(false);
          }
        } catch {
          if (active) setTeamsUnavailable(true);
        }
      })();
      return () => { active = false; };
    }, [revision]);
    React.useLayoutEffect(onRowsChanged, [teams, query]);
    const search = query.trim().toLowerCase();
    const matchingTeams = teams?.filter(team => team.name.toLowerCase().includes(search)) ?? [];
    if (search && (teams || teamsUnavailable) && !matchingTeams.length && !hasBotMatches) {
      return h('p', { className: 'bots-no-results', role: 'status' },
        teamsUnavailable ? '没有匹配的 Bot，暂时无法搜索团队' : '没有匹配的 Bot 或团队');
    }
    if (!matchingTeams.length) return null;
    return [h('p', { key: 'team-heading', className: 'bots-team-rail-heading' }, '群组聊天'), ...matchingTeams.map(team => {
      const working = Boolean(sendingCounts['team:' + team.id]);
      const unread = unreadTeams.has(team.id) && activeTeam?.id !== team.id;
      const members = team.botIds.map(id => profiles.find(bot => bot.id === id)).filter(Boolean);
      return h('button', { className: 'bots-contact bots-team-contact', key: team.id, type: 'button',
        'aria-label': team.name + ' · 团队' + (working ? ' · 正在派工' : unread ? ' · 有未读回复' : ''), title: team.name,
        'data-unread': unread ? '' : undefined,
        'aria-current': activeTeam?.id === team.id ? 'true' : undefined, onClick: () => onOpen(team),
        onPointerEnter: event => { if (event.pointerType === 'mouse') setHoveredTeam(team.id); },
        onPointerLeave: () => setHoveredTeam(current => current === team.id ? null : current) },
        h(TeamFaces, { members, working, hoverPreview: hoveredTeam === team.id }),
        h('span', { className: 'bots-row-text' }, h('strong', { dir: 'auto' }, team.name, unread && h('span', { className: 'bots-unread-dot bots-unread-inline', 'aria-hidden': true })),
          h('small', { dir: 'auto' }, working ? '正在派工…' : plainPreviewText(team.preview || '') || members.map(bot => bot.name).join('、'))),
        unread && h('span', { className: 'bots-unread-dot', 'aria-hidden': true }));
    })];
  }

  function walkRailRows(event, searchField) {
    const { key, target, currentTarget } = event;
    if (event.altKey || event.metaKey || event.ctrlKey || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
    if (!target.matches?.('.bots-contact')) return;
    const rows = [...currentTarget.querySelectorAll('.bots-contact')]
      .filter(row => row.getClientRects().length)
      .sort((first, second) => first.offsetTop - second.offsetTop);
    const index = rows.indexOf(target);
    if (key === 'ArrowUp' && index === 0 && searchField) {
      event.preventDefault();
      searchField.focus();
      return;
    }
    const next = key === 'Home' ? 0 : key === 'End' ? rows.length - 1 :
      Math.max(0, Math.min(rows.length - 1, index + (key === 'ArrowDown' ? 1 : -1)));
    event.preventDefault();
    rows[next]?.focus();
  }

  function InspectorRuntime({ bot, device, onChange }) {
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    const engines = device?.status === 'ready' ? device.engines : [];
    async function select(engine) {
      if (busy || engine === bot.engine) return;
      setBusy(true);
      setError('');
      try { await onChange(engine); }
      catch { setError('无法切换运行时，请检查设备和当前会话状态。'); }
      finally { setBusy(false); }
    }
    return h('div', null,
      h('div', { className: 'bots-model-row' }, '运行时',
        h('span', { className: 'bots-runtime-select' },
          h('span', { className: 'bots-runtime-mark', 'aria-hidden': true }),
          h('select', { 'aria-label': 'Bot 运行时', value: bot.engine, disabled: busy || !engines.some(engine => engine !== bot.engine),
            'aria-busy': busy || undefined, onChange: event => void select(event.target.value) },
          ...[...new Set([bot.engine, ...engines])].map(engine => h('option', { key: engine, value: engine }, engine))),
          actionIcon('m7 10 5 5 5-5'))),
      error && h('p', { role: 'alert' }, error));
  }

  function InspectorBotName({ bot, onRename }) {
    const [draft, setDraft] = React.useState(null);
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState('');
    const input = React.useRef(null);
    const button = React.useRef(null);
    const restore = React.useRef(false);
    const submitting = React.useRef(false);
    const editing = draft !== null;
    React.useLayoutEffect(() => {
      if (editing) input.current?.select();
      else if (restore.current) {
        restore.current = false;
        button.current?.focus();
      }
    }, [editing]);

    function finish(restoreFocus) {
      restore.current = restoreFocus;
      setDraft(null);
      setError('');
    }
    async function commit(restoreFocus) {
      if (submitting.current) return;
      const next = draft.trim();
      if (!next || next === bot.name) return finish(restoreFocus);
      submitting.current = true;
      setSaving(true);
      setError('');
      try {
        await onRename(next);
        finish(restoreFocus);
      } catch {
        setError('无法保存名称，请重试。');
      } finally {
        submitting.current = false;
        setSaving(false);
      }
    }
    return h('div', { className: 'bots-inspector-name' },
      editing ? h('input', {
        ref: input, value: draft, readOnly: saving, maxLength: 80, 'aria-label': 'Bot 名称',
        onChange: event => setDraft(event.target.value),
        onBlur: () => void commit(false),
        onKeyDown: event => {
          if (event.nativeEvent?.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === 'Enter') void commit(true);
          else if (!submitting.current) finish(true);
        },
      }) : h('button', {
        type: 'button', ref: button, 'aria-label': '重命名 ' + bot.name,
        onClick: () => setDraft(bot.name),
      }, bot.name),
      error && h('p', { role: 'alert' }, error));
  }

  function updateScrollFade(scroller) {
    const frame = scroller.parentElement;
    if (!frame) return;
    frame.toggleAttribute('data-fade-top', scroller.scrollTop > 1);
    frame.toggleAttribute('data-fade-bottom', scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 1);
  }

  function dismissSheet(dialog, finish) {
    if (!dialog?.getAnimations) {
      finish();
      return;
    }
    if (dialog.hasAttribute('data-leaving')) return;
    const sheet = getComputedStyle(dialog);
    dialog.style.setProperty('--dsh-dialog-exit-opacity', sheet.opacity);
    dialog.style.setProperty('--dsh-dialog-exit-start', sheet.transform);
    dialog.style.setProperty('--dsh-scrim-exit-opacity', getComputedStyle(dialog, '::backdrop').opacity);
    dialog.setAttribute('data-leaving', '');
    dialog.inert = true;
    const exit = dialog.getAnimations().find(animation => animation.animationName === 'dsh-dialog-exit');
    if (exit) void exit.finished.then(finish, finish);
    else finish();
  }

  function Teams({ profiles, editing, setEditing, openVoiceSettings, onOpenDetails, onCreated }) {
    const [teams, setTeams] = React.useState([]);
    const [selected, setSelected] = React.useState(null);
    const activeTeam = teams.find(team => team.id === selected) ?? teams[0];

    const [saving, setSaving] = React.useState(false);
    const [ready, setReady] = React.useState(false);
    const [loadAttempt, setLoadAttempt] = React.useState(0);
    const [error, setError] = React.useState('');
    const [picked, setPicked] = React.useState([]);
    const memberHint = React.useId();
    const memberList = React.useRef(null);
    React.useLayoutEffect(() => {
      const list = memberList.current;
      if (!list) return;
      const measure = () => updateScrollFade(list);
      measure();
      const resize = new ResizeObserver(measure);
      resize.observe(list);
      return () => resize.disconnect();
    }, [editing, profiles.length]);
    const fallbackName = picked.slice(0, 3).map(id => profiles.find(bot => bot.id === id)?.name).filter(Boolean).join('、').slice(0, 80);
    const teamDialog = React.useRef(null);
    const teamLauncher = React.useRef(null);
    const restoreTeamFocus = React.useRef(false);
    React.useLayoutEffect(() => {
      if (editing || !restoreTeamFocus.current) return;
      restoreTeamFocus.current = false;
      teamLauncher.current?.focus();
    }, [editing]);
    function closeTeamForm(afterClose) {
      dismissSheet(teamDialog.current, () => {
        setPicked([]);
        setError('');
        restoreTeamFocus.current = typeof afterClose !== 'function';
        setEditing(false);
        if (typeof afterClose === 'function') afterClose();
      });
    }
    const endpoint = '/api/bots/teams';

    React.useEffect(() => {
      let active = true;
      void (async () => {
        try {
          const response = await request(endpoint, { signal: AbortSignal.timeout(15_000) });
          if (!response.ok) throw new Error();
          const result = await response.json();
          if (active) {
            setTeams(result.teams);
            setReady(true);
          }
        } catch {
          if (active) setError('无法读取团队。');
        }
      })();
      return () => { active = false; };
    }, [loadAttempt]);

    async function create(event) {
      event.preventDefault();
      if (saving) return;
      const fields = new FormData(event.currentTarget);
      const botIds = fields.getAll('member');
      if (botIds.length < 2 || botIds.length > 8) {
        setError('请选择 2 到 8 位团队成员。');
        return;
      }
      setSaving(true);
      setError('');
      try {
        const response = await request(endpoint, {
          method: 'POST', body: JSON.stringify({ name: fields.get('teamName').trim() || fallbackName, botIds }),
        });
        if (response.status === 409) {
          setError('团队名称已存在。');
          return;
        }
        if (!response.ok) throw new Error();
        const team = await response.json();
        closeTeamForm(() => onCreated(team));
      } catch {
        setError('无法保存团队。');
      } finally {
        setSaving(false);
      }
    }

    return h('section', { className: 'bots-teams-page', 'aria-label': 'Bot 团队' },
      h('header', { className: 'bots-team-header' }, h('h2', null, '团队'),
        h('button', { type: 'button', ref: teamLauncher, disabled: !ready || profiles.length < 2, onClick: () => { setError(''); setEditing(true); } }, '新建团队')),
      ready && !editing && error && h('p', { role: 'alert' }, error),
      editing && h('dialog', {
        className: 'bots-dialog bots-team-dialog', 'aria-label': '新建团队',
        ref: dialog => {
          teamDialog.current = dialog;
          if (dialog && !dialog.open) {
            dialog.showModal();
            dialog.querySelector('input[name=teamName]')?.focus();
          }
        },
        onCancel: event => { event.preventDefault(); if (!saving) closeTeamForm(); },
        onPointerDown: event => { if (event.target === event.currentTarget && !saving) closeTeamForm(); },
      }, h('form', { className: 'bots-create', onSubmit: create, 'aria-label': '新建团队' },
        h('div', { className: 'bots-create-heading' }, h('h2', null, '新建团队'),
          h('button', { type: 'button', className: 'bots-create-close', 'aria-label': '关闭', disabled: saving,
            onClick: closeTeamForm }, actionIcon('M6 6l12 12M18 6L6 18'))),
        h('div', { className: 'bots-create-body' },
          h('label', { className: 'bots-team-name' }, h('span', null, '团队名称'),
            h('input', { name: 'teamName', maxLength: 80, placeholder: fallbackName || '为团队命名（可选）',
              onKeyDown: event => {
                if (event.key !== 'Enter' || event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229) return;
                event.preventDefault();
                if (ready && !saving && picked.length >= 2) event.currentTarget.form?.requestSubmit();
              },
            })),
          h('fieldset', { className: 'bots-team-members' }, h('legend', null, '成员'),
            h('div', { className: 'bots-team-picker', ref: memberList, onScroll: event => updateScrollFade(event.currentTarget) },
              profiles.length === 0 && h('p', null, '还没有 Bot。'),
              ...profiles.map(bot => h('label', { key: bot.id, title: bot.name },
                h('input', { type: 'checkbox', name: 'member', value: bot.id, checked: picked.includes(bot.id),
                  disabled: saving || (picked.length >= 8 && !picked.includes(bot.id)),
                  onChange: event => {
                    const checked = event.target.checked;
                    setPicked(current => checked ? [...current, bot.id] : current.filter(id => id !== bot.id));
                  } }),
                h(BotAvatar, { bot, size: 16 }), h('span', { dir: 'auto' }, bot.name),
                h('span', { className: 'bots-team-check', 'aria-hidden': true }, actionIcon('m5 12 4 4L19 6'))))),
            picked.length < 2 && h('p', { id: memberHint, className: 'bots-team-member-hint' }, '至少选择两位 Bot。')),
          error && h('p', { role: 'alert' }, error)),
        h('footer', null,
          h('button', { type: 'button', disabled: saving, onClick: closeTeamForm }, '取消'),
          h('button', { className: 'bots-primary', type: 'submit',
            'aria-describedby': picked.length < 2 ? memberHint : undefined,
            'aria-busy': saving, disabled: !ready || saving || picked.length < 2,
          }, saving ? '正在创建…' : '创建团队聊天')))),
      h('div', { className: 'bots-workspace bots-chat-workspace bots-team-workspace', tabIndex: -1, 'aria-label': '团队对话工作区' },
        h('nav', { className: 'bots-list', 'aria-label': '团队列表' },
          ...teams.map(team => {
            const members = team.botIds.map(id => profiles.find(bot => bot.id === id)).filter(Boolean);
            return h('button', { className: 'bots-contact', key: team.id, type: 'button', onClick: () => setSelected(team.id),
              'aria-current': activeTeam?.id === team.id ? 'true' : undefined },
            h(TeamFaces, { members }),
            h('span', { className: 'bots-row-text' }, h('strong', { dir: 'auto' }, team.name),
              h('small', null, members.map(bot => bot.name).join('、'))));
          })),
        activeTeam ? h(TeamConversation, { key: activeTeam.id, team: activeTeam, profiles, openVoiceSettings,
          toggleInspector: () => onOpenDetails(activeTeam), inspecting: false }) :
          !ready && error ? h(ConversationError, { message: error, onRetry: () => {
            setError('');
            setLoadAttempt(attempt => attempt + 1);
          } }) :
          !ready ? h(ConversationLoading, { label: '正在读取团队…' }) :
          !editing && h('div', { className: 'bots-team-empty bots-management-empty', role: 'status' },
        actionIcon('M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m14-14a4 4 0 0 1 0 8m6 6v-2a4 4 0 0 0-3-3.9M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z'),
        h('strong', null, '还没有团队'),
        h('p', null, profiles.length < 2 ? '创建至少两个 Bot 后即可组队。' : '选择至少两个 Bot 创建团队。'))));
  }

  function TeamConversation({ team, profiles, onUpdated, onSending, toggleInspector, inspectorToggle, inspecting, openVoiceSettings, autofocus }) {
    const members = team.botIds.map(id => profiles.find(bot => bot.id === id)).filter(Boolean);
    return h('section', { className: 'bots-detail bots-team-chat', 'aria-label': team.name },
      h('header', { className: 'bots-chat-header' },
        h(toggleInspector ? 'button' : 'h2', {
          className: 'bots-chat-identity bots-team-chat-title', title: team.name,
          ...(toggleInspector && { type: 'button', ref: inspectorToggle, onClick: toggleInspector,
            'aria-label': team.name + ' · 团队详情', 'aria-expanded': inspecting,
            'aria-controls': inspecting ? 'dsh-team-inspector' : undefined }),
        }, h(TeamFaces, { members, frame: 24 }), h('span', { dir: 'auto' }, team.name))),
      h(TeamDispatch, { team, members: profiles, onUpdated, onSending, openVoiceSettings, autofocus }));
  }

  function Offers({ devices, onAccepted }) {
    const [offers, setOffers] = React.useState(null);
    const [refreshing, setRefreshing] = React.useState(false);
    const [activeDecision, setActiveDecision] = React.useState(null);
    const busy = activeDecision !== null;
    const [readingId, setReadingId] = React.useState(null);
    const [readingClosing, setReadingClosing] = React.useState(false);
    const [decisionNotes, setDecisionNotes] = React.useState({});
    const readingLauncher = React.useRef(null);
    const readingDialog = React.useRef(null);
    const restoreReadingFocus = React.useRef(false);
    React.useLayoutEffect(() => {
      if (readingId !== null || !restoreReadingFocus.current) return;
      restoreReadingFocus.current = false;
      const target = readingLauncher.current?.isConnected ? readingLauncher.current : refreshButton.current;
      target?.focus({ preventScroll: true });
    }, [readingId]);
    function closeReading() {
      readingLauncher.current = [...(section.current?.querySelectorAll('[data-offer-read]') ?? [])]
        .find(button => button.dataset.offerRead === readingId) ?? readingLauncher.current;
      restoreReadingFocus.current = true;
      if (window.matchMedia('(min-width: 768px) and (prefers-reduced-motion: no-preference)').matches) {
        setReadingClosing(true);
      } else setReadingId(null);
    }
    React.useEffect(() => {
      if (!readingClosing) return;
      const timer = window.setTimeout(() => {
        setReadingClosing(false);
        setReadingId(null);
      }, 260);
      return () => window.clearTimeout(timer);
    }, [readingClosing]);
    const [notice, setNotice] = React.useState('');
    const [decisionError, setDecisionError] = React.useState(null);
    const [query, setQuery] = React.useState('');
    const section = React.useRef(null);
    const refreshButton = React.useRef(null);
    const inventoryNeedsRefresh = React.useRef(false);
    const focusAfterDecision = React.useRef(null);
    React.useLayoutEffect(() => {
      const previous = focusAfterDecision.current;
      if (refreshing || busy || !previous) return;
      focusAfterDecision.current = null;
      if (document.activeElement !== document.body && document.activeElement !== previous.button) return;
      if (previous.button.isConnected) {
        previous.button.focus();
        return;
      }
      const rows = section.current?.querySelectorAll('.bots-offer-row');
      const next = rows?.[Math.min(previous.index, rows.length - 1)];
      (next?.querySelector('button.bots-primary') ?? refreshButton.current)?.focus();
    }, [busy, refreshing]);
    async function refreshInventory() {
      if (!inventoryNeedsRefresh.current) return;
      try {
        await onAccepted();
        inventoryNeedsRefresh.current = false;
      } catch {
        setNotice('已批准创建，暂时无法刷新 Bot 列表。');
      }
    }
    async function refresh() {
      setRefreshing(true);
      try {
        const response = await request('/api/bots/offers');
        if (!response.ok) throw new Error();
        const { offers: refreshedOffers } = await response.json();
        setOffers(refreshedOffers);
        if (!refreshedOffers.some(offer => offer.status === 'pending')) setQuery('');
        setDecisionError(null);
        setNotice('');
        await refreshInventory();
      } catch {
        setNotice('无法读取 Bot 提议。');
      } finally {
        setRefreshing(false);
      }
    }
    React.useEffect(() => { void refresh(); }, []);

    async function decide(id, decision, button, note) {
      if (document.activeElement === button) {
        focusAfterDecision.current = { button, index: visible.findIndex(offer => offer.id === id) };
      }
      setDecisionError(null);
      setActiveDecision({ id, decision });
      try {
        const response = await request('/api/bots/offers/' + id + '/decision', {
          method: 'POST', body: JSON.stringify({ decision, ...(note ? { note } : {}) }),
        });
        if (!response.ok) throw new Error();
        if (decision === 'accepted') inventoryNeedsRefresh.current = true;
        setDecisionNotes(current => {
          const next = { ...current };
          delete next[id];
          return next;
        });
        setOffers(current => current?.map(offer => offer.id === id ? { ...offer, status: decision } : offer));
        const index = visible.findIndex(offer => offer.id === id);
        const next = visible[index + 1] ?? visible[index - 1];
        setReadingId(current => current === id ? next?.id ?? null : current);
        await refresh();
      } catch {
        setDecisionError(id);
      } finally {
        setActiveDecision(null);
      }
    }

    const pending = offers?.filter(offer => offer.status === 'pending') ?? [];
    const decided = offers?.filter(offer => ['accepted', 'declined'].includes(offer.status)) ?? [];
    const search = query.trim().toLocaleLowerCase();
    const visible = pending.filter(({ draft }) => [draft.name, draft.purpose, draft.engine]
      .some(value => value?.toLocaleLowerCase().includes(search)));
    const readingIndex = visible.findIndex(offer => offer.id === readingId);
    const reading = visible[readingIndex];
    function stepReading(offset) {
      const next = visible[readingIndex + offset];
      if (!busy && !readingClosing && next) setReadingId(next.id);
    }
    const readingOpen = Boolean(reading);
    React.useLayoutEffect(() => {
      const dialog = readingDialog.current;
      if (!readingOpen || !dialog) return;
      const wide = window.matchMedia('(min-width: 768px)');
      const sync = () => {
        const modal = !wide.matches;
        if (dialog.open && dialog.matches(':modal') === modal) return;
        const focused = dialog.contains(document.activeElement) ? document.activeElement : null;
        if (dialog.open) dialog.close();
        if (modal) dialog.showModal();
        else dialog.show();
        (focused ?? dialog.querySelector('.bots-offer-reading-close'))?.focus({ preventScroll: true });
      };
      sync();
      wide.addEventListener('change', sync);
      return () => wide.removeEventListener('change', sync);
    }, [readingOpen]);
    React.useLayoutEffect(() => {
      if (readingId !== null && !readingOpen) setReadingId(null);
    }, [readingId, readingOpen]);
    const deviceLabel = draft => (devices.find(device => device.id === draft.device)?.label ?? draft.device) + ' · ' + draft.engine;
    function decisionButtons(id, footer = null) {
      const note = footer ? decisionNotes[id]?.trim() : undefined;
      return h('div', { className: 'bots-management-actions' },
        h('button', { className: 'bots-primary', type: 'button', disabled: busy || refreshing,
          onClick: event => void decide(id, 'accepted', event.currentTarget, note) },
          activeDecision?.id === id && activeDecision.decision === 'accepted' ? '正在创建…' : '批准创建'),
        h('button', { type: 'button', disabled: busy || refreshing, onClick: event => void decide(id, 'declined', event.currentTarget, note) },
          activeDecision?.id === id && activeDecision.decision === 'declined' ? '正在拒绝…' : '拒绝'),
        footer);
    }
    return h('section', { className: 'bots-management bots-offers', ref: section, 'aria-label': 'Bot 提议', 'aria-busy': refreshing || busy, 'data-reading-closing': readingClosing ? '' : undefined },
      h('div', { className: 'bots-offer-inventory' },
      h('header', null,
        h('div', { className: 'bots-offer-heading' }, h('h2', null, '待审提议'),
          pending.length > 0 && h('span', { 'aria-label': pending.length + ' 条待审提议' }, pending.length)),
        h('button', { type: 'button', disabled: busy || refreshing, ref: refreshButton, onClick: () => void refresh() },
          refreshing ? '正在刷新…' : '刷新提议')),
      notice && h('p', { role: 'alert' }, notice),
      offers !== null && pending.length > 0 && h('label', { className: 'bots-offer-search' },
        actionIcon('M20 20l-4-4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0'),
        h('input', { type: 'search', 'aria-label': '搜索待审提议', placeholder: '搜索提议', value: query,
          onChange: event => setQuery(event.target.value),
          onKeyDown: event => {
            if (event.key !== 'Escape' || !query || (event.nativeEvent ?? event).isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            setQuery('');
          } })),
      offers === null && !notice && h('p', { className: 'bots-offer-status', role: 'status' }, '正在读取提议…'),
      offers !== null && pending.length === 0 && h('div', { className: 'bots-management-empty', role: 'status' },
        actionIcon('M4 4h16v16H4zM8 12l3 3 5-6'),
        h('strong', null, '没有待审提议'),
        h('p', null, '新的 Bot 创建提议会显示在这里。')),
      pending.length > 0 && visible.length === 0 &&
        h('p', { className: 'bots-offer-status', role: 'status' }, '没有符合搜索条件的提议'),
      visible.length > 0 && h('div', { className: 'bots-management-list' },
        ...visible.map(({ id, draft }) => h('div', { key: id, className: 'bots-management-row bots-offer-row', 'aria-busy': activeDecision?.id === id },
          h('span', { className: 'bots-offer-avatar', 'aria-hidden': true },
            h(BotAvatar, { bot: { ...draft, id }, size: 36 })),
          h('details', { className: 'bots-management-label bots-offer-details', open: true },
            h('summary', null, h('strong', { dir: 'auto' }, draft.name), actionIcon('M7 10l5 5 5-5')),
            h('p', { dir: 'auto', tabIndex: 0, 'aria-label': '提议说明' }, draft.purpose),
            h('small', null, deviceLabel(draft))),
          decisionError === id && h('p', { className: 'bots-offer-error', role: 'alert' }, '无法确认审批结果，请刷新后查看。'),
          decisionButtons(id),
          h('button', { className: 'bots-offer-read', type: 'button', 'data-offer-read': id, disabled: busy || refreshing || readingClosing,
            onClick: event => {
              readingLauncher.current = event.currentTarget;
              setReadingId(id);
            } }, '查看提议')))),
      decided.length > 0 && h('details', { className: 'bots-offer-history' },
        h('summary', null, '已处理提议', h('span', null, decided.length)),
        h('ul', { 'aria-label': '已处理提议' }, ...decided.map(offer =>
          h('li', { key: offer.id },
            h('div', null, h('strong', { dir: 'auto' }, offer.draft.name),
              h('span', null, offer.status === 'accepted' ? '已批准' : '已拒绝')),
            offer.decisionNote && h('p', { dir: 'auto', 'aria-label': '审批备注' }, offer.decisionNote)))))),
      reading && h('dialog', { className: 'bots-dialog bots-offer-dialog', 'aria-labelledby': 'dsh-offer-reading-title',
        ref: readingDialog, inert: readingClosing || undefined,
        onCancel: event => { event.preventDefault(); if (!busy) closeReading(); },
        onClick: event => {
          if (event.target === event.currentTarget && !busy) closeReading();
        },
        onKeyDown: event => {
          event.stopPropagation();
          if (event.key === 'Escape' && !busy && !event.defaultPrevented && !(event.nativeEvent ?? event).isComposing) {
            event.preventDefault();
            closeReading();
          }
        },
      }, h('div', { className: 'bots-offer-reading', 'aria-busy': busy },
        h('header', null,
          h('span', { className: 'bots-offer-reading-label' }, '待审提议'),
          h('nav', { className: 'bots-offer-reading-nav', tabIndex: -1, 'aria-label': '浏览待审提议',
            onKeyDown: event => {
              if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
                  (event.nativeEvent ?? event).isComposing || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
              event.preventDefault();
              event.currentTarget.focus({ preventScroll: true });
              stepReading(event.key === 'ArrowLeft' ? -1 : 1);
            } },
          h('button', { type: 'button', 'aria-label': '上一条提议', disabled: busy || readingIndex === 0,
            onClick: () => stepReading(-1) }, actionIcon('M15 6l-6 6 6 6')),
          h('span', { 'aria-live': 'polite' }, (readingIndex + 1) + ' / ' + visible.length),
          h('button', { type: 'button', 'aria-label': '下一条提议', disabled: busy || readingIndex === visible.length - 1,
            onClick: () => stepReading(1) }, actionIcon('M9 6l6 6-6 6'))),
          h('button', { className: 'bots-offer-reading-close', type: 'button', autoFocus: true, disabled: busy, onClick: closeReading, 'aria-label': '返回待审提议' }, CloseGlyph())),
        h('div', { className: 'bots-offer-reading-identity' },
          h(BotAvatar, { bot: { ...reading.draft, id: reading.id }, size: 24 }),
          h('div', null,
            h('h2', { id: 'dsh-offer-reading-title', dir: 'auto' }, reading.draft.name),
            h('small', null, deviceLabel(reading.draft)))),
        h('p', { className: 'bots-offer-purpose', dir: 'auto' }, reading.draft.purpose),
        decisionError === reading.id && h('p', { className: 'bots-offer-error', role: 'alert' }, '无法确认审批结果，请刷新后查看。'),
        decisionButtons(reading.id, h('textarea', { className: 'bots-offer-note', rows: 1, 'aria-label': '审批备注', placeholder: '添加备注（可选）', maxLength: 1000,
          disabled: busy, value: decisionNotes[reading.id] ?? '',
          onChange: event => {
            const note = event.target.value;
            setDecisionNotes(current => ({ ...current, [reading.id]: note }));
          } })))));
  }

  function BotTrigger({ bot }) {
    const [config, setConfig] = React.useState(null);
    const [prompt, setPrompt] = React.useState('');
    const [token, setToken] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [notice, setNotice] = React.useState('');
    const [editing, setEditing] = React.useState(false);
    const endpoint = '/api/bots/' + bot.id + '/trigger';

    React.useEffect(() => {
      let active = true;
      void (async () => {
        try {
          const response = await request(endpoint);
          if (!response.ok) throw new Error();
          const saved = await response.json();
          if (active) {
            setConfig(saved);
            setPrompt(saved.prompt ?? '');
          }
        } catch {
          if (active) setNotice('无法读取触发器。');
        }
      })();
      return () => { active = false; };
    }, [endpoint]);

    async function save(enabled) {
      setBusy(true);
      setToken('');
      setNotice('');
      try {
        const response = await request(endpoint, { method: 'POST', body: JSON.stringify({ enabled, prompt }) });
        if (!response.ok) throw new Error();
        const saved = await response.json();
        setConfig({ enabled: saved.enabled });
        if (saved.token) setToken(saved.token);
      } catch {
        setNotice('无法保存触发器。');
      } finally {
        setBusy(false);
      }
    }

    return h('div', { className: 'bots-routine' },
      h('div', { className: 'bots-routine-header' },
        h('button', { type: 'button', className: 'bots-routine-copy', 'aria-expanded': editing,
          onClick: () => setEditing(!editing) },
          h('span', null, '本机触发器'),
          h('span', { className: 'bots-routine-status' }, config ? (config.enabled ? '已启用' : '未启用') : notice || '读取中…')),
        h('button', { type: 'button', role: 'switch', className: 'bots-routine-switch', 'aria-label': '本机触发器',
          'aria-checked': Boolean(config?.enabled), 'aria-busy': busy || undefined, disabled: busy || !config,
          title: config?.enabled ? '停用并撤销令牌' : '配置并启用触发器',
          onClick: () => {
            if (config.enabled) {
              setEditing(true);
              void save(false);
            } else {
              setEditing(true);
            }
          } })),
      editing && h('form', { onSubmit: event => { event.preventDefault(); void save(true); } },
        h('label', null, '触发时发送的消息',
          h('textarea', { value: prompt, required: true, maxLength: 2400, onChange: event => setPrompt(event.target.value) })),
        h('button', { type: 'submit', disabled: busy || !config }, config?.enabled ? '保存并更换令牌' : '启用触发器'),
        config?.enabled && h('button', { type: 'button', disabled: busy, onClick: () => void save(false) }, '撤销触发器'),
        token && h('label', null, '触发令牌（仅显示一次）', h('input', { readOnly: true, value: token })),
        token && h('p', null, '本机地址 ', 'http://127.0.0.1:4328' + endpoint),
        notice && h('p', { role: 'alert' }, notice)));
  }

  let pluginReturnSelection = null;
  let browsingPlugins = false;
  const pluginReturnListeners = new Set();
  function setBrowsingPlugins(value) {
    browsingPlugins = value;
    for (const listener of pluginReturnListeners) listener();
  }
  function subscribePluginReturn(listener) {
    pluginReturnListeners.add(listener);
    return () => pluginReturnListeners.delete(listener);
  }

  function PluginReturn() {
    const visible = React.useSyncExternalStore(subscribePluginReturn, () => browsingPlugins);
    if (!visible) return null;
    return h('button', {
      type: 'button',
      style: { position: 'fixed', top: 44, right: 20, zIndex: 100,
        padding: '8px 14px', borderRadius: 20, border: '1px solid currentColor',
        background: 'Canvas', color: 'CanvasText', cursor: 'pointer' },
      onClick: () => {
        setBrowsingPlugins(false);
        host.openWorkspace?.();
      },
    }, '返回 Bots');
  }

  function Bots({ inventoryRevision = 0 } = {}) {
    const preferenceState = settings.usePreferences();
    const preferences = preferenceState.preferences;
    const railScroller = React.useRef(null);
    const [query, setQuery] = React.useState('');
    const [hoveredBot, setHoveredBot] = React.useState(null);
    const [sendingCounts, setSendingCounts] = React.useState({});
    function trackSending(id, change) {
      setSendingCounts(current => {
        const next = { ...current };
        const count = (next[id] ?? 0) + change;
        if (count > 0) next[id] = count;
        else delete next[id];
        return next;
      });
    }
    const clampRailWidth = width => width < 160 ? 80 : Math.max(160, Math.min(328, width));
    const defaultRailWidth = 288;
    const expandedRail = React.useRef(defaultRailWidth);
    const [railWidth, setRailWidth] = React.useState(defaultRailWidth);
    React.useEffect(() => {
      if (!preferenceState.loaded) return;
      const expanded = clampRailWidth(preferences.sidebarWidth);
      if (expanded !== 80) expandedRail.current = expanded;
      setRailWidth(preferences.sidebarCollapsed ? 80 : expanded);
    }, [preferenceState.loaded, preferences.sidebarWidth, preferences.sidebarCollapsed]);
    const railDrag = React.useRef(null);
    const saveRailWidth = width => {
      if (width !== 80) expandedRail.current = width;
      settings.controller.set({ sidebarCollapsed: width === 80, sidebarWidth: expandedRail.current });
    };
    const resizeRail = (width, persist = false) => {
      const next = clampRailWidth(width);
      setRailWidth(next);
      saveRailWidth(next);
      return next;
    };
    const [searching, setSearching] = React.useState(false);
    const [workspaceIconOnly, setWorkspaceIconOnly] = React.useState(false);
    const visibleRailWidth = searching && railWidth === 80 ? expandedRail.current : railWidth;
    const searchId = 'dsh-bots-search';
    const searchInput = React.useRef(null);
    const searchButton = React.useRef(null);
    const restoreSearchFocus = React.useRef(false);
    const [panelWidth, setPanelWidth] = React.useState(320);
    React.useEffect(() => {
      if (preferenceState.loaded) setPanelWidth(preferences.inspectorWidth);
    }, [preferenceState.loaded, preferences.inspectorWidth]);
    const [panelSpace, setPanelSpace] = React.useState(0);
    const inspectorDocked = panelSpace >= 320;
    const panelMax = Math.max(224, Math.min(600, panelSpace));
    const visiblePanelWidth = Math.min(panelWidth, panelMax);
    const panelDrag = React.useRef(null);
    function resizePanel(width, persist = false) {
      const next = Math.round(Math.max(224, Math.min(panelMax, width)));
      setPanelWidth(next);
      settings.controller.set({ inspectorWidth: next });
      return next;
    }
    const [inspecting, applyInspecting] = React.useState(false);
    const setInspecting = value => { applyInspecting(value); settings.controller.set({ inspector: value }); };
    React.useEffect(() => { if (preferenceState.loaded) applyInspecting(preferences.inspector); }, [preferenceState.loaded, preferences.inspector]);
    const [inspectorMounted, setInspectorMounted] = React.useState(false);
    React.useLayoutEffect(() => {
      if (inspecting) {
        setInspectorMounted(true);
        return;
      }
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduced && inspectorDocked) {
        setInspectorMounted(false);
        return;
      }
      const timer = setTimeout(() => setInspectorMounted(false), reduced ? 170 : 310);
      return () => clearTimeout(timer);
    }, [inspecting, inspectorDocked]);
    const [inspectorPage, setInspectorPage] = React.useState('details');
    const restoreTeamPageFocus = React.useRef(null);
    const teamPageBack = React.useRef(null);
    React.useLayoutEffect(() => {
      teamPageBack.current?.focus({ preventScroll: true });
    }, [inspectorPage]);
    const [shareStatus, setShareStatus] = React.useState(null);
    const [avatarEditor, setAvatarEditor] = React.useState(null);
    const [avatarEditorLast, setAvatarEditorLast] = React.useState(null);
    function openAvatarEditor(id) {
      setAvatarError(null);
      setAvatarEditorLast(id);
      setAvatarEditor(id);
    }
    const avatarEditorRef = React.useRef(null);
    const avatarEditorToggle = React.useRef(null);
    React.useLayoutEffect(() => {
      if (avatarEditor) avatarEditorRef.current?.querySelector('[data-bot-avatar-shape]:checked')?.focus();
    }, [avatarEditor]);
    React.useLayoutEffect(() => {
      if (!avatarEditor || !avatarEditorRef.current) return;
      const owner = avatarEditorRef.current.ownerDocument;
      const dismiss = event => {
        if (avatarEditorRef.current?.contains(event.target) || avatarEditorToggle.current?.contains(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        closeAvatarEditor();
      };
      owner.addEventListener('click', dismiss, true);
      return () => owner.removeEventListener('click', dismiss, true);
    }, [avatarEditor]);
    function closeAvatarEditor() {
      setAvatarEditor(null);
      avatarEditorToggle.current?.focus({ preventScroll: true });
    }
    const inspectorToggle = React.useRef(null);
    const inspectorFocus = React.useRef(null);
    const restoreInspectorFocus = React.useRef(false);
    React.useLayoutEffect(() => {
      if (inspecting && inspectorMounted) inspectorFocus.current?.focus({ preventScroll: true });
      if (!inspecting && restoreInspectorFocus.current) {
        restoreInspectorFocus.current = false;
        inspectorToggle.current?.focus({ preventScroll: true });
      }
    }, [inspecting, inspectorMounted]);

    function closeInspector() {
      restoreInspectorFocus.current = true;
      setInspecting(false);
      setAvatarEditor(null);
    }
    const [template, setTemplate] = React.useState('');
    const [avatar, setAvatar] = React.useState('initial');
    const [avatarBody, setAvatarBody] = React.useState(null);
    const [pointerGaze, setPointerGaze] = React.useState(null);
    const [focusGaze, setFocusGaze] = React.useState(null);
    const [createReaction, setCreateReaction] = React.useState(null);
    const createPortrait = React.useRef(null);
    function gazeAt(tile) {
      const portrait = createPortrait.current?.querySelector('.bots-mascot')?.getBoundingClientRect();
      if (!portrait) return null;
      const bounds = tile.getBoundingClientRect();
      const offset = (from, to) => Math.max(-3, Math.min(3, (to - from) / 26));
      return {
        x: offset(portrait.left + portrait.width / 2, bounds.left + bounds.width / 2),
        y: offset(portrait.top + portrait.height / 2, bounds.top + bounds.height / 2),
      };
    }
    const createAvatarWatch = {
      tile: event => { if (event.pointerType === 'mouse') setPointerGaze(gazeAt(event.currentTarget)); },
      focus: event => {
        if (event.currentTarget.matches(':focus-visible')) setFocusGaze(gazeAt(event.currentTarget.parentElement));
      },
      leave: () => setPointerGaze(null),
      blur: () => setFocusGaze(null),
    };
    const [name, setName] = React.useState('');
    const [purpose, setPurpose] = React.useState('');
    const [selected, setSelected] = React.useState(() => pluginReturnSelection?.botId ?? null);
    const [section, setSection] = React.useState('bots');
    const pendingSectionFocus = React.useRef(null);
    const composerAutofocus = React.useRef(null);
    const [creatingTeam, setCreatingTeam] = React.useState(false);
    function navigateSection(next) {
      setError('');
      if (next !== 'teams') setCreatingTeam(false);
      setSection(next);
    }
    const [activeTeam, setActiveTeam] = React.useState(() => pluginReturnSelection?.team ?? null);
    const [unreadTeams, setUnreadTeams] = React.useState(() => new Set());
    const viewedTeam = React.useRef(null);
    viewedTeam.current = section === 'bots' ? activeTeam?.id : null;
    const [teamRevision, setTeamRevision] = React.useState(0);
    const [probing, setProbing] = React.useState(null);
    const [probeNotice, setProbeNotice] = React.useState('');
    const [probeResults, setProbeResults] = React.useState({});
    const [addingHost, setAddingHost] = React.useState(false);
    const [hostError, setHostError] = React.useState(null);
    const [hostLabel, setHostLabel] = React.useState('');
    const [hostAlias, setHostAlias] = React.useState('');
    const hostDialog = React.useRef(null);
    React.useLayoutEffect(() => {
      if (hostError?.field === 'alias') hostDialog.current?.querySelector('input[name=alias]')?.focus();
    }, [hostError]);
    const hostLauncher = React.useRef(null);
    function openHostDialog(launcher) {
      hostLauncher.current = launcher;
      setHostError(null);
      setHostLabel('');
      setHostAlias('');
      setAddingHost(true);
    }
    function closeHostDialog() {
      const dialog = hostDialog.current;
      dismissSheet(dialog, () => {
        dialog?.close();
        setAddingHost(false);
        hostLauncher.current?.focus({ preventScroll: true });
      });
    }
    const [deviceWarning, setDeviceWarning] = React.useState('');
    const [deviceError, setDeviceError] = React.useState(false);
    const [devices, setDevices] = React.useState([]);
    const [deviceId, setDeviceId] = React.useState('local');
    const availableDevices = devices.filter(device => device.status === 'ready' && device.engines.length > 0);
    const creationDevice = availableDevices.find(device => device.id === deviceId) ?? availableDevices[0];
    const engines = creationDevice?.engines ?? [];
    const [profiles, setProfiles] = React.useState([]);
    const appliedConversation = React.useRef(null);
    React.useEffect(() => {
      if (!preferenceState.loaded || !preferences.lastConversationId || appliedConversation.current === preferences.lastConversationId) return;
      const bot = profiles.find(entry => entry.conversationId === preferences.lastConversationId);
      if (bot) { appliedConversation.current = preferences.lastConversationId; setSelected(bot.id); }
    }, [preferenceState.loaded, preferences.lastConversationId, profiles]);
    const avatarWrites = React.useRef(new Map());
    const [avatarError, setAvatarError] = React.useState(null);
    const [loading, setLoading] = React.useState(true);
    const [loadingDevices, setLoadingDevices] = React.useState(true);
    const [inventoryAttempt, setInventoryAttempt] = React.useState(0);
    const [inventoryError, setInventoryError] = React.useState('');
    const [editing, setEditing] = React.useState(false);
    const createLauncher = React.useRef(null);
    const createDialog = React.useRef(null);
    const createRailButton = React.useRef(null);
    const createHeaderButton = React.useRef(null);
    function closeCreate(afterClose) {
      const finish = () => {
        setEditing(false);
        if (typeof afterClose === 'function') {
          createLauncher.current = null;
          afterClose();
        }
      };
      const dialog = createDialog.current;
      dismissSheet(dialog, finish);
    }
    React.useLayoutEffect(() => {
      if (editing || !createLauncher.current) return;
      createLauncher.current.focus();
      createLauncher.current = null;
    }, [editing]);
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState('');
    const activeBot = profiles.find(bot => bot.id === selected) ?? profiles[0];
    React.useEffect(() => {
      if (preferenceState.loaded && !preferences.lastConversationId && !activeTeam && activeBot?.conversationId) settings.controller.set({ lastConversationId: activeBot.conversationId });
    }, [preferenceState.loaded, preferences.lastConversationId, activeTeam, activeBot?.conversationId]);
    const [unreadBots, setUnreadBots] = React.useState(() => new Set());
    const viewedBot = React.useRef(null);
    const viewedBotId = section === 'bots' && !activeTeam ? activeBot?.id : null;
    viewedBot.current = viewedBotId;
    React.useLayoutEffect(() => {
      const id = viewedBot.current;
      setUnreadBots(current => {
        if (!id || !current.has(id)) return current;
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }, [viewedBotId]);
    const visibleBots = profiles.filter(bot => (bot.name + ' ' + bot.purpose).toLowerCase().includes(query.trim().toLowerCase()));
    React.useLayoutEffect(() => {
      const scroller = railScroller.current;
      if (!scroller) return;
      updateScrollFade(scroller);
      const workspace = scroller.closest('.bots-chat-workspace');
      const launcher = workspace?.querySelector('.bots-rail-workspace summary');
      const measure = () => {
        if (launcher) setWorkspaceIconOnly(launcher.clientWidth <= 80);
        updateScrollFade(scroller);
        if (workspace) {
          const width = workspace.clientWidth;
          // Room details share the chat column on desktop. Individual Bot details
          // keep more room for the conversation and switch to a sheet earlier.
          setPanelSpace(activeTeam && width < 768 ? 0 : width - visibleRailWidth - (activeTeam ? 160 : 520));
        }
      };
      measure();
      const resize = new ResizeObserver(measure);
      resize.observe(scroller);
      if (launcher) resize.observe(launcher);
      if (workspace) resize.observe(workspace);
      window.addEventListener('resize', measure);
      return () => {
        window.removeEventListener('resize', measure);
        resize.disconnect();
      };
    }, [section, profiles.length, visibleBots.length, visibleRailWidth, activeTeam]);

    React.useEffect(() => {
      let active = true;
      pluginReturnSelection = null;
      async function load() {
        try {
          const result = await readInventory('/api/bots?view=profiles');
          if (!result.ok) throw new Error();
          const data = await result.json();
          if (!active) return;
          setProfiles(data.bots);
          setLoading(false);
          try {
            const inventory = data.devices ? data : await readInventory().then(response => {
              if (!response.ok) throw new Error();
              return response.json();
            });
            if (active) {
              setDevices(inventory.devices ?? []);
              setDeviceWarning(inventory.warning ?? '');
            }
          } catch {
            if (active) setDeviceError(true);
          }
        } catch (error) {
          if (active) {
            setInventoryError(error?.name === 'TimeoutError' ? '连接 Bot 服务超时。' : '无法连接 Bot 服务。');
            setDeviceError(true);
          }
        } finally {
          if (active) {
            setLoading(false);
            setLoadingDevices(false);
          }
        }
      }
      void load();
      return () => { active = false; };
    }, [inventoryAttempt, inventoryRevision]);

    React.useEffect(() => {
      if (searching) searchInput.current?.focus();
      else if (restoreSearchFocus.current) {
        restoreSearchFocus.current = false;
        searchButton.current?.focus();
      }
    }, [searching]);

    async function create(event) {
      event.preventDefault();
      if (saving) return;
      const fields = new FormData(event.currentTarget);
      if (!creationDevice || fields.get('device') !== creationDevice.id || !engines.includes(fields.get('engine'))) {
        setError('请选择有可用 Agent 的运行设备。');
        return;
      }
      setSaving(true);
      setError('');
      try {
        const result = await request('/api/bots', {
          method: 'POST',
          body: JSON.stringify({
            name: fields.get('name'), purpose: fields.get('purpose'),
            engine: fields.get('engine'), avatar: fields.get('avatar') ?? 'initial', avatarBody: fields.get('avatarBody') || null, device: fields.get('device'),
          }),
        });
        if (result.status === 409) {
          setError('这个名称已经在使用。');
          return;
        }
        if (!result.ok) throw new Error();
        const bot = await result.json();
        closeCreate(() => {
          setProfiles(current => [...current, bot]);
          composerAutofocus.current = 'bot:' + bot.id;
          selectBot(bot.id);
          setInspecting(false);
          navigateSection('bots');
          setQuery('');
          setSearching(false);
        });
      } catch {
        setError('保存失败，请检查 Bot 服务或重试。');
      } finally {
        setSaving(false);
      }
    }

    function readInventory(path = '/api/bots') {
      return request(path, { signal: AbortSignal.timeout(15_000) });
    }

    async function refreshDevices() {
      const response = await readInventory();
      if (!response.ok) throw new Error('无法刷新运行设备。');
      const data = await response.json();
      setDevices(data.devices ?? []);
      setDeviceWarning(data.warning ?? '');
      setDeviceError(false);
    }

    async function retryDevices() {
      setLoadingDevices(true);
      try {
        await refreshDevices();
      } catch {
        setDeviceError(true);
      } finally {
        setLoadingDevices(false);
      }
    }

    async function addHost(event) {
      event.preventDefault();
      if (saving || !hostLabel.trim() || !hostAlias.trim()) return;
      const fields = new FormData(event.currentTarget);
      setSaving(true);
      setHostError(null);
      try {
        const response = await request('/api/bots/devices', {
          method: 'POST',
          body: JSON.stringify({ label: fields.get('label'), alias: fields.get('alias') }),
        });
        if (response.status === 409) {
          setHostError({ field: 'alias', message: '该 SSH 别名已登记。' });
          return;
        }
        if (!response.ok) throw new Error('无法添加主机。');
        const device = await response.json();
        setDevices(current => [...current, device]);
        closeHostDialog();
        try { await refreshDevices(); }
        catch { setProbeNotice('主机已登记，暂时无法刷新设备状态。'); }
      } catch (error) {
        setHostError({ message: error.message });
      } finally {
        setSaving(false);
      }
    }

    async function checkHost(device) {
      if (probing) return;
      setProbing(device.id);
      setProbeResults(current => ({ ...current, [device.id]: '' }));
      try {
        const response = await request('/api/bots/devices/' + device.id + '/probe', { method: 'POST', body: '{}' });
        if (!response.ok) throw new Error();
        const { reachable, runtimeReady } = await response.json();
        await refreshDevices();
        if (reachable && !runtimeReady) {
          setDevices(current => current.map(entry => entry.id === device.id && entry.status === 'offline'
            ? { ...entry, status: 'connected', engines: [] }
            : entry));
        }
        const result = runtimeReady ? 'Agent 已就绪' : reachable ? 'SSH 可达，Agent 尚未连接' : 'SSH 连接失败';
        setProbeResults(current => ({ ...current, [device.id]: result }));
      } catch {
        setProbeResults(current => ({ ...current, [device.id]: '无法检查 SSH 连接。' }));
      } finally {
        setProbing(null);
      }
    }

    function deviceGroup(label, entries) {
      if (!entries.length) return null;
      return h('section', { className: 'bots-host-group', 'aria-label': label },
        h('h3', null, label),
        h('ul', { className: 'bots-management-list' },
          ...entries.map(device => h('li', { key: device.id, className: 'bots-management-row bots-device-row', 'aria-busy': probing === device.id },
            h('span', { className: 'bots-host-icon' }, actionIcon(device.id === 'local'
              ? 'M3 4h18v12H3zM12 16v4m-4 0h8' : 'M4 4h16v7H4zM4 13h16v7H4zM7 7h1m-1 9h1')),
            h('div', { className: 'bots-management-label' },
              h('strong', { dir: 'auto' }, device.label),
              device.engines.length > 0 && device.status === 'ready'
                ? h('small', null, device.engines.join(' · '))
                : device.status === 'connected' && h('small', null, '无可用 Agent'),
              probeResults[device.id] && h('small', { role: 'status' }, probeResults[device.id])),
            h('span', { className: 'bots-host-state', 'data-ready': device.status === 'ready' && device.engines.length ? '' : undefined },
              probing === device.id && h('span', { className: 'bots-host-progress', 'aria-hidden': true }),
              probing === device.id ? '检查中' : device.status === 'offline' ? '离线' : device.status === 'ready' && device.engines.length ? '可用' : '已连接'),
            device.id.startsWith('device-') && h('button', { type: 'button', disabled: !!probing, onClick: () => void checkHost(device) },
              '检查 SSH')))));
    }

    async function updateProfile(event, id) {
      event.preventDefault();
      setError('');
      const fields = new FormData(event.currentTarget);
      try {
        const [device, engine] = JSON.parse(fields.get('runtime'));
        await saveProfile(id, { name: fields.get('name'), purpose: fields.get('purpose'), device, engine, toolScope: fields.get('toolScope') ?? undefined });
      } catch {
        setError('无法保存 Bot 配置。请检查名称、可用运行环境及当前会话状态。');
      }
    }

    async function saveProfile(id, fields) {
      const response = await request('/api/bots/' + id + '/profile', {
        method: 'POST', body: JSON.stringify(fields),
      });
      if (!response.ok) throw new Error('Bot profile update failed.');
      const saved = await response.json();
      setProfiles(current => current.map(bot => bot.id === id ? { ...bot, ...saved, avatar: bot.avatar, avatarBody: bot.avatarBody } : bot));
    }

    async function updateAvatar(id, avatar, avatarBody) {
      const pending = avatarWrites.current;
      const previous = pending.get(id);
      const write = (async () => {
        await previous;
        setAvatarError(null);
        try {
          const response = await request('/api/bots/' + id + '/avatar', {
            method: 'POST', body: JSON.stringify({ avatar, avatarBody }),
          });
          if (!response.ok) throw new Error();
          const saved = await response.json();
          setProfiles(current => current.map(bot => bot.id === id ? { ...bot, avatar: saved.avatar, avatarBody: saved.avatarBody } : bot));
        } catch {
          setAvatarError(id);
        }
      })();
      pending.set(id, write);
      await write;
      if (pending.get(id) === write) pending.delete(id);
    }

    function openCreate(event) {
      createLauncher.current = event?.currentTarget ?? null;
      setError('');
      setTemplate('');
      setPointerGaze(null);
      setFocusGaze(null);
      setCreateReaction(null);
      setAvatar(createAvatarPalette[Math.floor(Math.random() * createAvatarPalette.length)]);
      setAvatarBody(avatarCharacters[Math.floor(Math.random() * avatarCharacters.length)]);
      setName('');
      setPurpose('');
      setEditing(true);
    }

    function closeSearch() {
      setQuery('');
      restoreSearchFocus.current = true;
      setSearching(false);
    }

    function handleWorkspaceKey(event) {
      if (addingHost) {
        if ((event.metaKey || event.ctrlKey) && ['n', 'f'].includes(event.key.toLowerCase())) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (searching && !editing && event.key === 'Escape' && !(event.nativeEvent ?? event).isComposing) {
        event.preventDefault();
        event.stopPropagation();
        closeSearch();
        return;
      }
      if (inspecting && section === 'bots' && !editing && event.key === 'Escape' && !event.defaultPrevented && !(event.nativeEvent ?? event).isComposing) {
        if (activeTeam && inspectorDocked && event.target.closest?.('.bots-chat-workspace')?.clientWidth >= 768 && !event.target.closest?.('#dsh-team-inspector')) {
          const composer = event.target.closest?.('.bots-team-conversation textarea');
          if (!composer || composer.value.trim()) return;
        }
        event.preventDefault();
        event.stopPropagation();
        closeInspector();
        return;
      }
      if (event.key === 'Escape' && !event.defaultPrevented && !editing && !creatingTeam &&
          !(event.nativeEvent ?? event).isComposing && !event.target.closest?.('dialog')) {
        event.preventDefault();
        event.stopPropagation();
        closeBots();
        return;
      }
      if (event.defaultPrevented || editing || creatingTeam || event.altKey || event.shiftKey ||
        !(event.metaKey || event.ctrlKey) || (event.nativeEvent ?? event).isComposing) return;
      const key = event.key.toLowerCase();
      if (key === 'n' && !loading && !saving && devices.length) {
        event.preventDefault();
        event.stopPropagation();
        const launcher = event.target?.closest?.('.dsh-bots') ? event.target : createRailButton.current ?? createHeaderButton.current;
        openCreate({ currentTarget: launcher });
        return;
      }
      if (section !== 'bots' || !profiles.length || key !== 'f') return;
      event.preventDefault();
      event.stopPropagation();
      setSearching(true);
      searchInput.current?.focus();
    }

    React.useEffect(() => {
      // Either shell may leave focus on body until the first click.
      function handleUnfocusedShortcut(event) {
        if (document.querySelector('#workspace-panel-bots')?.hidden) return;
        if ((event.metaKey || event.ctrlKey) && ['n', 'f'].includes(event.key.toLowerCase()) &&
          !event.target.closest?.('.dsh-bots')) handleWorkspaceKey(event);
      }
      window.addEventListener('keydown', handleUnfocusedShortcut);
      return () => window.removeEventListener('keydown', handleUnfocusedShortcut);
    });

    const pluginNavigation = host.pluginNavigation;
    function openPlugins(packageName) {
      const navigation = host.pluginNavigation;
      if (!navigation?.openList) return;
      pluginReturnSelection = { botId: selected, team: activeTeam };
      setBrowsingPlugins(true);
      if (packageName && navigation.openBundle) navigation.openBundle(packageName);
      else navigation.openList();
    }
    const openVoiceSettings = pluginNavigation?.openList
      ? () => openPlugins('@deepseek-ai/dsh-experimental-voice-input-bundle') : undefined;
    return h('section', {
      className: 'dsh-bots' + (section === 'teams' ? ' bots-team-view' : section === 'bots' ? ' bots-full-chat' : ''), 'aria-label': 'Bots 工作台',
      onKeyDown: handleWorkspaceKey,
      onCancel: event => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (inspecting && section === 'bots') closeInspector();
        else closeBots();
      },
    },
      h('style', null, `
        @font-face{font-family:"Geist Bots";src:url("data:font/woff2;base64,d09GMgABAAAAAHLYABQAAAABAQgAAHJiAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGoYFG4GfHhyHTD9IVkFSh1s/TVZBUjwGYD9TVEFUgTgAhRAvfhEICvZo3iMLhEIAMIGoaAE2AiQDiQAEIAWIGgeLSQwHGyLxFWxXY6CewOalNZfPMyrYrmbcDkTU+r1qNsKGjQMg3hwT/X9SUhlDE9iTFqA63e4PtWQjlBo5goYcMo0ZqbViQ0jvqjjmPNf7mgM3sj6o9UXp+5FQOzPJbOE3Jx5hd/ytpmpjm0pYR9BzruG68ZnXxBVYEMSHMTAwnWpYTZ0wG3f74drkjkO9/6wik1904hQkUpdYDWmJLZFY0pNBEcb7IndF19PSj1kEuE38iIQcX4SK1qgisnr6gFERPc4+OgJHpJCEZJaAxtzpl8/CAc8Rzfk/exe9hCSEEEII4fAAIZilNJgFLUVSVAJFvJRHwV/VaP29R8UpddoiNaXiVOXz+nnW8vzTuOd/7TP3wUxgI76kJCdlOHSryZ2cIZquptBglVCzlLbxtmnUViK7SXY3ySbepI23Th21In7G/T/8PXD3nBn2TjlRgXtD5X9y8/sLj1BKDapUxtT7bcyW//zF1njpmb9ZiFmfWWVarEkKASLEBdHC8/y9O39WtzE54I1pQBMnULgfMHXC/yed9r1BDQhtGTCKA5+y+w8Yu+u5KTKSj4v2ymuaz5wFYG/AcWQSNAC4Gc+jnNqMoTBjlTBQYlhwJCcyUAFAfd3JRQxiCQASnZhHqyFanw2SSW3yoCX0NbQNST3t3wtitjLDMjrC5AKDqIA84tpO+X06q19d3aKW2DLteMgws7s+RPtdEF0YdkmaA4IIKEPg+LL735x+fyVLjuNAgT8DDtDyE8VJ5/zdX+xoswDARzSdN21KaWKzLNlCv34uhbKnT9eI6JKKPh395+QWaAu0BXoHtIXfybyEh3836/8kJIGEQAIRQoAECxKklEmpQGl9rGsus5371L9E9JqP7HZnzdqZmk8LlCIJoX/k9iCCRPK2rIWh3PYL4J+AWGsmndQZSiFWlgOPgZDfTBA9mlsoDTKxz8xQv/38r2Up7Xf/esMojtKulKeklnaUQvEVkpgOEEUkKHYzvaO5v32jkPtSnpPkmC+vzpmFSM1ChCEkZmZqQ1ED6jKABowZGnBonv//5Ts7529ae2sUMo7ILxzFmpQ23KS7P9QiUaXLCBVnQXUjMR6jHCDqZv81T3ETF1IgRjKJJB6jsPi8Nst2/GZ9wAogFg0Avz5FhfaXZNmjGdM4u2Ovj9m5AFmWtePzAVIVIKiqtCnTXV2t97qtAh1g0Vb5e1PN9j8EYcVLSyr9y//yvwzHWjacAi9Url26i4tdgNhdENICJO8Wq7QAeeeF4gdFn0BS8hHgRVKekUNMdEofIH3zSZ2sZTgfpHMIoWhCyJ2L0k2fq9pFpXFRea4oO5eRnseb+MCsd5v0rcACzGRv+jFSDL5rR3UVmRIi8/WOe9fUUvNIKU12j6zTMTxCIATCUNraqc9r6/omVq3JfU/2LaGEQYYiEoJIENcL3e/m91MrGjK6RrIPCSoSZQkEqSUm9d3XvQOzYiqtAy27c6EL4OPV3wvhCgBLAZ8AzmKjCObOihAGadQMEAWeVGgw8LQnvyyX5FkeJYJ28yAgeri/vhBImAZti/nf7CJ/usjUXBR6sFgmIo65HKSrbQ4BKwHpaBFUHkZoocuC6HIR7791yCyoIEMB/BLgHMA+wHoIUIDAf9gqBByCQYDnn/XrBzD/O7gICECv+OSXH37/oxc+evGj73/+zW8/+S7Nt6adaVIcEx+U7pSelL/zy7u/PqQt6yn9Gv16/Q79PmPOWDSWjWtMN06aaXPeituIHbfn7AXnJudW53bnbuce5wkX2Q/3V/eUffvB6n58v7hfqtjHOxW5EqykKn2V/ip22DscHG5Vhaq3qla1GjZ5dC1Qk2tKLX1gO3rcQbj+ZWvailucozRIw7SfrtelQ7VRa8jMn4WzT9yE5t35SjPZzLZaEi/Iwl88tn2+T5fb7by+OWCaZMNsXY/r43dlQ+1sjtJRY7XFBSme08lAz4WnUReneIGXOMMFFljhyCK8gjyMhSQjmEbIU9AY6dIlzShlFtN87E/81J/5mU/FzUQrmAVZIISPrxB7yUZST5pJO+mG4zAN52EWFiFTllKqQqwTO/ahfXvSnPT76VC5AUU87a+nfHZt3pxPrrOsJLgEIcDFG7lwf2tccvQTuBYACKDzvG7ablGymjetVNpiyi2hbMcNBVFKqMABAATg70VLW0wZVxVWAlmAUF5kCADnUQEOHqWahWkqYG7/a8tRdlwUmQBWZ9ZXlID43IrcYhBflFmlBSsU8E4Z40S9e97iwlsrtCDreF0gubh4fx8QAIKGLg4FvSio1PWEALOnvaKu9ATayqQSofhoeBACBg15iBU0JAs2hAJXV9fgIWBYNwJheiOAUHhFAhVH1sydmDMy41JSr+zsJRlVf6gY0JA2lkFDCGCjSKFiq/nDeGjwYmALWEcAt6sWsHlgRNWqVvw98jV9EDt/t6dJ4t38UWbZvNuC7zRW2/yOyRe4u3cTvMM85eBusFEccQn2k0cMrF+2bUoEc0Q0Cw35AJgLWuBptqK8NQxQJ79YEpIozULEpYRlx2qsRXMKCGV3QHai2S0OIuvP79huwNbY9k24R9KWqqkMEM061+nLuWQQ+Rm4LD/yqVz8plpK2c6Z7My6LEnXwN+csfSmq6E/Tg+OOoqCRcRH5wXQj76iMnJzL3liryh+gbvj6VbX2GODvYalBhta1eus2XcVyYCpygCPfQYhdpwFmPobyf0m0Q5fQFD2zTkYvxXNiI3Q6YbYubiiP79YtvIZGNag1Yzfw25N44dILrWOE/tGy07v+I7wtizXnozyygvx+XZSeGAY+aRs0Ynvt7pxlYldax4X5FlrG9ti3nrGhgxcWjSWT2mo37fRC6+vHq3cNEk9rWHcOUZi63kT9BnlQEKXX/YbzbHSkOe8du6C6aWTzdruMYlJOzhSYteOXvh3LrehC91O2A2R54sy2nJASFgckLmLiZqYZHoE3M551aqGndjctE57MNyLwb1Fawgyk8FeSauiw2xI7LQqYOaw6Z1QRvjO43xSsKfTaX7INVZ2SiQVWHJy2iTsVALOnv/6TlGOyNy6hNlwLTD8Z9ycKHdGvXW/3b5E9MBzDHoV/OxCnfqhwdWAu359A+AywAnAXsBaq50rhdh2RcwWcvtzgVIXcoBSbLaysi1L6dmTBP/S85VPLebSYKs6Pdh8tH4QvB3sApaqm6yJIDhz8B/rPhVTBf+52l19taC8+esGK1ZEoSUvixIU5WYbbDIvQuRKw/9mq7csbalqSiGGo9NBI48FCUopaNIXEhoXw138VzY86FYMucw285OptCEtqlyLWwukwGQNP5O8LzB3y32AUdjLUjRZWp8ZW3M1fb/czl606sIua1m64BrEsuEoidz0rjJA6/IGmTQqxkk7fH3Gr5oz3YEwT9v+jOhj/q2133BJDQg0R9WGeBLX2G5AGRFtAoRoh4eXaZdFhSI8JbHRocrBuzirxt9kXBVQZgiWpkGf2mu0uvMCjh20D/ssaczOzCZ4VW+wD2fc9SKmUyGkqbP4YC6k2goCp+MzAo4Lt32RWJiAqP8DqEaho3qyn6Cb5TR6pUKILZNAaqj1XJA6yOmhUhwRMWT/hP2vjGHAR9fML4cNG0kSCOZtzH9sYwB+KPe/rvdAE5itjuNwyb+ubUQWFj7flxVrSSYVGN0t27wtF3uCy9FcHWW++jEY8Fb5lvXJbbqUDLX3/P46HusWhwuM1t7424JxnZFwTe4341jYJbKJe7VN+OQ4Jvvq8wSXRAucgEN/t2pvr1+CcroGRq7VSUKnMU+X6l7dL6xitWr7GYTKP6m5P7l5KF5dF+wOx9ewPAD9HCw2sOG4j2pvMdD6jhG7HHhaL2xagjYzwTotcqvkJ5hDAdUYnuVhr/Viuo/do6cRrmptPFKBNc+qbXqeJepuWNYf37sd/2RMAItyJmV62GDjqh0u1dTW4h60pdVyb+75Qcor8mV2FXn8faldbosJTJT5mEPQnen8qeMs7Fa6QfdjHgvg1ZbHNP/kLDhG+RVeN1Oo5629XL4z6JZrDcegt5o+kt+0Soh7jL5r+7snuE7qZQtVm8uXM5Yh6un2HIx5OILHs9/GYu3QG/4xyE6redq069CpS7cevY474aRThgwbc94Fl113x133PfTIE89MeOO9KX/52z/+9Z8ffgoKwhAOiO6NALH/0e4smmndCW4eEWojYu3EUAfR00n4ugium4j0EF29Up+TRF+LmCEiyGlCcZbQDRPPJuAsmYbzZBLeJTPwPpmHj+US/2IEvgJJwtdkAr4hSZglEzBHELhI4nCJIDAv450Wx2EdZAq2SAoae3cABn8/NmbzNmdTttNmbLftuDoLerDH7Al73o4VU/AReWkAeznOOzpOGVOudsJO2pJm8vvqQhLCOEAtNSsjFCALMYBEU7dN+t1EY0R0oU5vIHWXObUdi5iq5Jpy/yp/CP1kTiVMt1wNzk8JkaMAEsgkAkRAQ2p2MD0UIAcqQKKrQ7ffnHGIERzuOgX9IgW0juXZQhGNRwuKe+gic9yPXG8HnOveYhkz36GCHrPiUCqrrpXW1i4aGqTYfSSUUH9gBtKvyk+pu6yjTW3bG7mshTEtVemEZSuCOo0CAyrDMKI1/N1QvnRc0NB8USn7tLRhrnrOmL8lk0oK0dFBZ5TBRXOdn0+yBP95o+fIhLiAtksPzdS6ngKbOdKRcZmnXOdaHXcuF2j68D4nj1iMgyapoQOvujO41Gxdjk5O4mR/Z2Qn7khkO8bvbqTKZU156rI2+lxl+DILdOdJ+TftWubGm6e1rpd3FQhqjgGdgcRLpSlo5lPDkdaypvbK206RbLwXO2et96Qd0U+QuC8k6RqKkXFzVsToa/MioW4uDcF1nZgYhbCo9bcs11Glipm3bVy58p42vIziqHNqZLDuD6rbS5o5jwQkQm4R97iMCvIOBCzUGkxI4f0zRt+f8ESIvRjTkyn/+FGovyoydZ9vAx+OeFVm+H5A9diI46htvsJK/eRpygPEPKK2VGtvSKCjvOotlMsI1J0jozpfaZ37G19ya1wj+1xJjaafAJwT1kdVKsy6jg/J9kAXSjiDbr7BKFxz5jJpajawGoorCce5f2bOCq8YGNnbAz0q2c+rla3hEdQqXGU0tT3Ztwm1QHMsY051861utJY5Mnm17QovFnTmRVCHDp1RJciOzlVYyxbtRxB4RdI+K3R2DsmqhDepv0jNkvAK6Iww4BIujfT7HqtA99av+RBeN+odHZqnxW5gRwlL4xGqr22Z2eBpcp7jLcwAbDBGo+soapNJg++5l9mH5xLD4jbaaZGCUq+9pMp3G7YvlzeaOYKLgISPfISwRysrsj4F1z73hyxzNABOjYken+yiDj5YnurFBWI02F61pRuf0GAESga1QgdeC0upyUWMIrjhRw2QJZyXIfA0ptobkw/rYsYcX2kUjwEuzm0WBic6iuXz3vWYmBie0oALBc5RjNgLvhkIHwR7bDyeNDNekUmpWYvLAhzF+3hK6Lj2uGcmk3xxKqCuIYOBTYBL7VZljrMl8p7zOVk/xwVWEhKq7M0Rj5Tel6LwJDESWGES4DhXsC1+FVAbSaj3L5YiYuohdJalyYWRS07cIAEG9hnMZz2OxSHSaP87LZU6f9f0aGWMa4bwrVk1gxNBWeg9bmN+yLkthL/EiGh01n5HXZr4BUbVHpvtpDivtb40D//FHIqTYeDRZnMQs2xsKx7nYsQwhcExKWEnHDPejyPWp6HL1ei7nqQFVYuLNh4jInTm85tVr9X6xjq/rC/ZV2X0aPWQ/pbxUWr0ES8d4ODau2d9dcU17qmaBR141Z3ABZDgCKDrKT1LeEfCuxAfTjObB5+mlyZ45t8xkItazLxzb/7mdbGWjTFhm/WsT9cQ+njXJMje1a8GCE4F8FgAZkLFeG/6bBZjXhjq4qdrKnQuSk9eMdNKf9BtRfW/M5loPAgG7UicUls1J7OMDi+afUcjOJ0pedfOIz5S3DOXfKO1m4xk7N+4zZ6cdEYEtcBQOsFLXyiXmv5Nz0OGfbo5MUc4VnBQowsij+KnrMWkZNFkvOusfaHBKbpunmwXdJrLpkcGf9yXDles6xbjeQQF1hlurdgl/j+3OY8axbkuvTuld6G7c04VO2ZZ3cUF1Do6kWDT5iuhBNAxV6/u0jWtNXfocZqjcT3iPqyGWmJ54bpRFea3ZEQfkq0b9ybqq3dhZfBRriuhMcVKeLslCzR0ur93Vnrw4I1+snvs5del/7W/UR7bMaetU2x1BpB4/0n4mio8RmjjAKNWMebaC3kMvb9K6+vKnAufB296rlBc20KnBxosjW2IHn1F9Fy5oXtne4400lGrcODR2ncPGVgzqBU68NKskC18ZqlkDbR4odZ2CAfw6wi/1QB66Yd4wujb7PsJ1IzXORoe4ntOucz1Du8I3dJDnzVw6c4Z9tk7eub/tJWiozCOfK1gZ6SwfsX+a/vOuVI+AGIa81fNFK5VXodjdWtmPf2tUX+dhcq/zsQ08PW1oS14YKVBxi2toT20Od79BFjrq1eNpBLWQrqPeArURFYg42gE6sWvMB5de03hyvBfOj7/ls39qYeB8N/zcSvBzYMWhtZfn7o5598XqtJvt9DNqsr/kOiFKB19/eBQIgvg598LTeotJ9Hb/DVH9tpbC6QWe38Esgn0DOU/XpyT/oS8VKJX1SFExdaHcwcHUlK8T4t+fKtecx03pNvwPlO1BcamFzrvskWuTy93xz0rPJhe7ZEJa7xpG73/+iZTwWEzzO83mp035rQLOdOgj8JyaowooDWqzXCqGsyWUafJAsN1r53gcp1sM+p9klurkweeuivfY3eyfgQIgIeoCsENS7wxmClUglY2icpp6+Cg2joC/sMVBY11BVQ6LmNb6rfwKq/cs8zt2gH8rjpQzzOfZBU1dPW/5VrWxVrH3O89kOWZJ+qcc0qF87RL4rKrKqd9z6NLXHMJc6yPjWJTN4r/iFM80GJXBbThkmpLAzsdvRBGFUPFPVpvniab7M2SLcapxx5FaEnrZUCaZT3MQVRtNgvYWg0k18KL6P9HJECYaAgEhIUNp0MHwsGB4xJA9OnDCRlBJIyJSJlgIZlBzNnC2ZFD7NnDKSggDhzgHDnicOKGwZ0HNk+edHnxpsOHDyGlABSBAiFBomDU1PiiRcPEmAlJkkIgVSpEQ0PfLOmoMuTDFChAVagQUqQIplgxqhIlMKVKIVpaXGUq0VWpxlSjhp5a9ZgaNDDQaA6+Zs245moh1aqV2DzzOGjTxkW7ds46dJDr1MlOly5i3bo56dHDVq9eCsedwHPSKYaGDOE57TQjZ51laswYa+edZ+mCC2QuusjEJZeQLrvM3g03OLrjLp577jF3330WHnjA3EMPWXjkEYnHHjP2xBMSTz1l7JkJZt54w8p779mYMsXVX8GBgImFMNAwMdERCDpY2Hh06MBxcBjj0kMnIGBDnz6CkBGMhDEmKSkOEyaESGYw5mzgbNmis2NHSq6Jq/XoXs3EwY3BM39UIfuqGhgFzcWgiIURoBZFeqj4chNBGAQYMVzgZqSpYeYUNRExJ2HGnRsHCi6c2ZPQJy59J2QVuwW66Sr6WSYsWJajQ5YT0C+Z3CUTGskUyZQ1W3Jm32NBFAIBS3PJc/Lpl9ef1lEzNlu2/L0WFYokQviYCFw8uvj02FJwpJaqWKMz/yt2CeP+UBwe8G3MHzcCOfa/aWi7j8AoRr5AV2r7wdG8jJQ/PuqGiMnbywX1UYPgJESoMOEiRIoSLUOmLNly5MqTr0jJiNnMpo0jbiPiXQS3gXADAAAAALCycXuyAAd6084t/bMQBdCVSxPImfy/+o4SBP9vxzGOjcLxeRKpZEnKfBr3fkMeS/8/l8Y0DXNwOEUNMSJapbeBuTaGBPvrfNX8F/m+w1GFvvWGIBJStvslHC1we9zllP1+KZcOiQycKY7yI9pRcRHLf6/vxOz7aOjZYUzyxtTjlJECmJOzVi7+nTjz5tJyqDtLW1YKFcci5VUouKgwPxP64zCWgGYh8bWYS6pLKyD8sm4GgVfhwNc7/zJwMdFR4NGt2lyWTh6iMovRt+dXRuxpjsC77nnGZvultSrlL+Sdh4YNsELBgMBNtjVL0gbwh1CQRHgIz2EuewHfJJhXcdUPL1H05KtwQhwMx2B+OMrTkTABqjZ3vV44gRBzjGZD1xKrcaOqJVZN68fPBOw8dSsi+/O0zsEgv1oOaPj+FBogrBBwCB+ikLgLYZdX2AA4SMr57kZ/wGv7q1UPqILzwveeEYIiKUx/x4jt6PcjxlJnCpqQiWgsTIUsJxFTBPEEyWyiTBQXP9UCPVNCNLSKMxybrSMwzkVMKgsDOWlIUzsovbwHFWZRikzTE8Tq5GLULQhPoKWgAdlYSdbwVsywW5tA4xPbGkBJEg0zyR/jT7Ma5DyAHHdhufErrwpJI+75thxcNMb8EJP13tJLMDsiqPyhPPlzLg9y87iYwE1PZ6np8IfxCBscGsbK8uYIMWttiGj5xywAlwsgJqV/Bh/uAsqj0xYh1PJge9nCWUvEhjwm+Kz+mTLDQHREQzjY0pMolZMqFTQyaClUKlc/+DvPJDdbmSSFEqQplkC9Pld0GILjaqKa9yLZMGAeBhgFSH4ICTc3RSBQQh8SKWoABtzAWmUTDEEOtvrCQkxwvJKnUVmqGdoaAihyNL/nDGJBJwhMML9ZhFI0SeegVh1d8eI+S+drmUqJDXiG7oqaruSr/a6YppEp4ssQAp4LDrgWsA2w/A/+nvHNzLvAae7Nh+14xMJHDT+h62lHn9f/Dux8D65+CCOflfHncPSr/0v3ZxwBzwEC8JZdHTXRbe56zHt44Aj+9Phx51/df6NOD4/YRnVj2NjQueyFJVfMV/uvtV+zXgtcZ35QdUN6S3/LeAu/rRznjgvHpeO6O+DTsLtVd/l3hXc9d4P3Ku/p7ssfFH8FP3Q+an4UfeJ90v+08Dv2s2vPGp9xn41NMH+onmiccE5MPi/8uexl9UvpS/lL02vpa/1rw2vza+i1+3XP69E38AjOD8/GtHu1N3670fjWf+bNW82Hzc/++7D9uHO/89KF8Yv5/YmLN14Sq6XqyctTV45due7KXVfFg56DE9eI9DUNf6PUmLpx1e2+drk9pCf0Qf3+e+GPBh4ClpNRDgwGoG+e5T/32vxv8/0Xf6/S/ohuJ+vGjqN1sAsAPHxeftXaYA0wfwErM6g4HW5h0EcCpYLcBRXk7iQBXB5fvafgHF/G5GlwuyPu8jG75oiASBhCLuTjH///ArQtziGBlwFkYkYBNiOgtfZ8gOUIwHbYtbcXVCEA9I9mMeK+rwIkOU+hEmQoUacNAuBkckC6YirnNkxX/hzbEcsiIM9yG2Y76VbMTdJ150tWLCyydXG13XFBsFgDPaRCerlXYyulmr7STiFRSDjw0mynn+bIyficymhqoSqCU3Ambr5ZQIpJKWlGWpEupDcZSO5cNTNdvLp0wP/pwGaOvG20uzgSdxLgDWecokeKSMmFO5NeXVcY/yGc9InA/2fSkHn+j3kA/33fMQDfP97lnlRZsoGzbz6pYkeZc4AoAdd5agqADzFo9V4eCO92AbcmfeO0Z875MxR4Y8J1N4z5ywmXHXfeSaf85D8/nPUaQmDRwSWgT8iAhJQJkilzduwpOHDkxJ0HT1583HbBeI7BtWRQChQkRBi1aDFiJUmlMUuaDAWKFCuhVaZKtRq1Gtz01a1EYNAZ//N/k6Z88y5LvDfXo0ThQ67iUwA+tS+G/OKtkVzNHi0e22mHXYbRYCgYqOiY2PTw6OIzImJIjMOMNQuWbFj5h4wbZy5ceZMrpTKNL3/T+QkQLEq4CJFmipdghlDpcmTKkifbv3JVKjdbhTqF6tnKz1zE44GH7rjnvrsQYDEMIsBEdCEJctSXvvbyzWFnMeESO0WhCuw0RepFnzMUi492lhL6V8A5SrXOvnaeZBfCLtBM7RzYRVqoF4tdsgl1Z9F5cL65Rf1nDyw8F1h+JMCwEqhXAaDB+riX8HIz6UgSoaq86q6GxqUyATQaHhsLoGk6alKN1cjE1a2cukzw42JQ02px9aXmOnHy0evjUSUjqj52pav6VMUaFpIWr0O5HGXSUTP19KTUNW/is9SXsU6qkSSboV1kcHkiAgqi61MbEUY1JmNiyPPNsbG2WeXOTZJ/xo2goIleZCB0BVqtjrvZqsCl82v22TVlGu9yyCPII0vMYgfcrH337LZTKVImpwPRer2U+1XgI1dSmJ1CczXN4jivNxEhQj/2I54yfroPzYnNxm5na40dwxAw3iAFXs8ZwnJprelWCtPQH9M+s7lPcs+qalZJcnZRLgbpjEUSGbc52qXdlkmUabPZA21JpapONB7sksg+KnQf32eV4R8VX/veHaFDawevYZvzSQWExSavMyAAH/PAgGYvpdnPmRkS/KZOq0ZmSeXzLuggInw4JuKiv7nl34tZKZZR5MJv5OY/t6yWJH8XoBIuxX46dLNzeqZ9VRdUE37Kv96EhodUx6sFxi/MPqXYR96p1+K54zvWVzrrNPSy5zDWs1IcT5ApACPWgGUu32461R+iAl9qzbAOrfWVm4IpqzJ2KXTKr0YvMxObqPnzrFXNNYI83vp2aOQZQx4EEn72bVDlB6J8kISMZsrOiuW3XD2DseyYTg8vIyWpwlfxrO6yBI56hU5ymu8vH2UhDCD51v2TTyX7CVsDnTi4Vd1seWMtj4ppLvhAGu+/K8SWyXkWB/PIDLJ385M9jOsCaEDaAOlSe67WDiL3k6XofjdwGGeGsxq5zU3s+MYnrUTx+jH3JNjm33j9Fwa7YnBd4Z4qF59A/bK50uObRo3iz19umCA/Q5PkVojOdMyfnqL0sIRTDXrL4liNfLmhyD5S9dKM3yrsUbGRQUetYlsHnPApFwUtTEwYzbJ/DZjBzOmBNtGA7Mfk6GvPl10Q64EYgRCS5tiuyyZQ5HKnt/e5l3Pylkq1Pitwzbn4UD78IX0/VuSR8t3XwdE2MyRPHt9U5rPM4/cGw2z8Y8ivlHTmIWruSJL0rT/hVPb9mdPZo+VQkM1lJLKsbxhosyluIO+fiMKJfUd20ByUB62e+68hC5fr1Ur2Wq3vLG90nI/zstRLoJxJ2eJy8LGb5QHJ/zD2XPECErA3XxiZ3+0NIwkbltlZM/k7XcsQjecnUb2VVjLKR9gx5bnACGRoSRdoG5bVT2qIwJGSKXcfTdnmuPogxlR7seLDLPfV7z/fGh5kdVFlFtavaJz8ymNW5h37lVsDbAuZqNJZe2tnTa9yK70SNGt6eQleF9lPNFvbhOzjcZT+9O1WtX/ycSmhSJJikFmKyq3qfK9cftx7hayCwGO+w8AAptjDQBA1vNJxSkh56V8whCwDAsFOV96PglHmO/oX/nzRTwO1jMs/7IKLqd85J11Hd/14sitY0F1Hm1iG6irDu6Pu+5sS0XuVYt2qvxejAdSYnmX5Z3FfOfMv2cPUfe+LFYlu2Eq3k322+6BosLemdZwWvFryufuM0iMtFB89InssR301eXGVe6VuNeUua55CfXP6TJhQ7oEFy73dnDn/Uo3tO4MMrdZyjq26zCua4wup6/PGROa0kFAzPB+jGK1Mr+NcuIptUK2PxIWyQonKxTvvmT3nslPvm3pcaRGrVhGU6rtc7S3P8OmEBjyH3/A0YD++MkCn5Davzx1HZdpUrX9vrTMuc5rmT4L7IJ5KciK+78vYmwc31duK7WFkkJowROhC9BeRGzaXJfarVXNy+Zoz9goYSJ+Lix+NRRxMqHkSlkXfJ9yPoCGpTftLf01+lCIfhgX3u6vgQphBNhBq93bToX9astcbjc57axnt2anlUi8VDCSXKLY5FNWGCCuYU8p9vDtCe1mjAR+kLRKNTX/RWbPzzEnSt+yKR30TGyE6yUPCTHsLOVRi+AvQl8bAnRnclobOwT8LyhmPdxMTKYGa9I8fMLjV9WSSCDVnIB9LNPRsM/uLU+WaWCZ3nBipfZ2RJJnYWqsmDMJScpBNbcOA6i7JFMf3tMP2oLAX9+2T9O6dhGTMds87JpK4Dza8N6qRNv85fzmdL9p3yH414qIEzrYQqc5eYbLK/D+Vkq+ZR6tVjyssr01uaqqz1OAVymIYImnaJ+2ja7DCvdx6NDYp0+V8g+EtU+32dZPPKcE14+7qQspnPNt+8sNdmACFuaq6k6J5jvw04cER/59B9TLmC4XqTb9KiTQVDiTCRhWOPJk9/2gLks52cP0e17n4Szu3u8ur03ixnMZa5YSyyltT2+lASYoAuY00pm0m55HFwYCXPd0KI08NQ8a2rJZadc0f1nlamoVszs0snxGUl1/aHNJh0jixwlQfpD6pT3W+iFV6ZUStlqZC+OWONOdmKiCN1bO6OUf/HlGMoiE+8ozfxlfLdCLkQs6qTKtgJzmbgQ7DAoMzox63o8O6VXvZE22L/NTKuLk6sSLmDuiM44v34Dpz0wh7DEvUVZ3FGIMoRiAW7VDY5JyTRTWMuc2wWqeS3AgizXTroQ32otkQJ4aBXF5XFueRYnEW353E4ebC6zi9LRnHVCLuZ982iCcxUcA+spGBpQXsMyuWtmZhShrIdnvxtbrz2lwuhqz3h87fzu75mWVVy9a5Rb9Kw+azqOw5yfue0zneMPxjowE21YVZHa0D2nq1MUzpUIvuy706K8JfaTkVhUiB/pzhPHlO4afibeqqgzVVx8T8maKZf5tfXHlx7i7nuxud5Rvf4+wBwf2tqhmnBb8uPBQljS9MRoFg2ZnbCfaf9XH6X6mEI28ssvVeDcjQMaCZudK8IpIU8SwYV8aI5LqI7hXdY2e8o5hap1YTRmyG7iO8WoWaUrp/D4qZ8Z1B8vDoKHlkZ3J8zfZf9MvCjGJHdyCEZlDN6nBYsyqDoJ3prkJPmFHodIwuNwPNzFdbnx3c0b/r8Kbe+I0rVmzc1C1KjJcn+Qud+zkaF/11OGHri23vseBja+LWHEsDhczU9jh+pK/PcXRHRso3ZkB7CqEQoxAN+SPuFCla63J3rE47SFNELYnPfcsjyZoZj50+FYDHhCA6409+7vS+ZL/CLHPWHr+jgM2E00b1EAgNMECsLQCh9k7/O/tGt8dEyoQxQ6axa6BCxt/dc9MdSf33gNN3bEG1mKmJ7LNs3epavcGpvBtW3MTStKFh/8zqYDIFypnpXUHX4dFR15FdyemMKBq3+uGSKO3Fc4hqVTisWp1DcYwVjrO+inmgjJnd2ek4MjCIX/GVlqUm9dn0QRr/2Rhn/NWT8Hgqs37wSS+ZtctX017ZmhxOEllcusZLy1Zn7EAzc3+yXZxGdYkhGflEecETFIUgELXzngBV++mz7hgIhlO0+yw9Ntm2OJNxJr/df/K+WlCtY8mdlrwdCcfRbA4/ujM7k0Nz2NFcwvIYJAkMlmyuFJzJtEQdyTni5R5SuiZDbFaaUIOkQ07GBTQzRY4+mbYLFrfhllZ3EMJ1DKjsvYDuWV2h8R1WxT+gCMhgdMH4KyCa6VlisPYzbCFGqgOjOBqppQZiN/3gt6XL3eVdEqFNoVeHe6QYMaSF0nPNIUZYCGMcBewyypp+I0m8NFiR07eRMqMpPCQG5yse0Tz66xFIYnqmTOYJ9zv+mE/rDEATn6yamBRUgDNpD7L3s2lgBL4/ajcuJneRiU89Ptn9vZzdDzDfJF91573aMNCQ80v8XTrvRFOIgqvzvx/L+6tDz+hgM6gPLqsZot+Ph5iNNHjM8nQ5UJR0+ZknmwOMkEl14XTSnGJ8JBrO9I2kvyy9wqzAxQsXsGfEst3dfpLFxhQ4n2dt4x5rTN7cZGkHT1lk2m5TiyBn0+GTIsB0KKr6+aHgHKZjcSSQHhocqtk7YfQk2nnYIZTNQyT1xyoGRMa86bPWiH5Eu5ymtct6UczSY8YnJ1SzJp+mfBY5LD4bopVbx8L/Qy0ZTqdNZyBw4F+g8ol7Z5HOGfqHOF6usqYR1TKfTxR8cnAScfVEoq4cJLGI2AGjnh1EOwCrAO9HdMtpWresH8UNMaHOPR1grMfUSsydi0ahY5Ol21oQTesSYx2ggGVJIYplPh8p+sVjUQTagvfoGSdGhkNiLtlh7mgK6o1NAbOow+rJRSOeHvBJZ5Wkb1XXyGr91hXe+NwyLDZ/nZNa1nIwfnEBNmDQjZKUbiQ0g6mCIhPe5OOtWre1lMSoaMxFhTDMHfH58MwE0gIu/GNog3WI3U7jROP3LOWBs7gpDkSHNKkcg+WpAOPFNwyhTo3WL/BK5EgO0o46nJqRDASrg7I6mvqf0SOYFeFFqDsGYuewCVQosjpjHg8RAzEztM3uA/+31Ao1hJQf1vlog0uJqc0uF64HVCldCvKX4621N5osaL71czv+gVzPqx9+77t7jnlPXs8OTINB0QZ5Fh1ZCBaK8PSZcM3a8ELvFciMb/E7FiAXVjyNNLVpXCJeyOyjEbvKruIkG2CxgTbYJKSOk2QhHQYiwcaH+iTBDQIDoeCG1b7n0ZJKuJRvIJx4kVWADYgT+RTFGNaPYB+tW16wkxg1ISopVzGI3v+4Om/xS1qN3kCmXOIVTxRRVEQKrHV5a04z9n9uic52dqKuRQS3sgMQ1BJAWlvqRf3X0xRf40q4OqJCiopcGpI3+snOz1X+KlZYqgADq1VKRANLLsHXhqjBrOX0vNNrkLVOUI7YGNULX8pbTJx/28G/tSUAQb3CGRHNAwAxpfjsDSPzEdiollMyvvPxNhXgFWCJ9uyQF2CsOmd1/yNPv3UshBV5BXVCWy7cZQ2K2114gFF9QCvXRJprzeinLnaAJxRiwxSIuYYourvkUGIg7UF9fms+2B+WSL3K2Lq+KTNlJmmDWdjrZGnbyDajxaToOGFU2uzQNcC3o5B1Dp3Pvt0UiYvO4g44+C+Qsd6Yjza6lHaNyUbZ9HQptW6GaQ5ZwZ0hXc3DJ3ddwzaceMx6y46vOB6+28uPRye7aHzP/sEBDv9gvpqXmD678WxqYPZfixK7P97zMcjsxw31BxNNDX+fG/3d8RXu+p/Q715RgIwmRi34oeOTH8DB2kn5vVb7Ec1gRXNeQ/1Nm2/2ekJtsmNWZEXR9PwF+kUXC8obmhoTg19prWs5VZ6S/ZMlpV5wvVYdiVGUlAhXJE4qz2kWHJe7nBDYnpTS2xJE71/uff71UPcpicKZ/hUh9PDICHpkRdgfYMWiUf1wie/3RpP7tmjaVtOw0UCKWtEt+T8ZwfHifbie96PJFp0BeodoamKgRzX/5HMWltf+3xHhdy2whRgF2U3LRrGsTBk1KFsIGsG4cWkiy99CAzlzYtVgfiDIYJiDKkTkqr4hDumEXGpabfJIDCqr2ma1KgZDjPnkkkSvPStS+XSwh6KKS/3z01kChePjErDpkUIi8XX0bjAh+Ij/v3k08GA6+iXGEB5iLPPrEUeAdki5downl5ACRlS0Y0eCqZFx39rRcq6tz6gbtNlMg4sNoJ1JDdu129PB+ofNY70wGc9Gy/HQ3OOHfJJS+2c9WLaln2LLrD06bT9GmIaH9TavNRgkJRwbwm0XO7itNomE67AJwfODui+GLxMpj9A3iGB6ZEZxYwrsmc6JDrjT4oqkHCVlf8MjYbU6kJZaLBmpKqCGMed7ZZEl4ZTLAneOdzi9ZNSMGD14KOjFjUjUTERhm1ojs+hQxKqTaWxqUMANDvrLoPCcF67Lk2M7QB9SDWftFkuPQT+EE6bhIb0tNOxW7EmF6h4waXMGk1WCcYQ2mYTrtLVKJRYhxyGRcu0ID7Qy3aMh4+GREeOR0bDbQ0cbDo+OcEJur4/et6UnYf+wT9/+6e4Z+0AhvZE+V/x73CrsD+7xaT8iEjSwUqherf/DM7d9L1nWtzmLP13k7YItkMf2OW8tx2KSX90EVecfcN/N3nbPvR2JuXPhn97Bvr5YjO612SSuvD6rrq3dZkVF9tbwL5LFZpa4wMSi/3wPo/C9OHCubnuL77QeWMPCt/e+orT1PFQm1lWzpciloBU1axGDVKx8ecOTx8uHtHBQ63rykPRblT2f01Xf4Gmt0dTU19RUfb3IpLDscgTSaU23Osw4N+tcmlSUEZyGwy/KDl81flZ6K8PP7NXuBDu1Xla5+VKAy2rZwCELWurZzxmMvvvEe+OC5OmBaqPOoTY5LeCwVkXWucX/4kI2fdr4yamSSObmHwPJkKF2sbSXPK6ltHWrelgTFrBbG4xrFS0PGv64xnYwKwzGqx0W155QbG9xwyqVGu62BuONXMsHjopH2Uca3tUJzxl/5yqNfgMGHbHlWVBHmUqVQjGkUG6PAB5z2wvjcy8k0gfrG8BFO1hxh0nMIoB8MTNAcaBjrUx9JHVPgLi3mmndjDT/F/8rPiU9OM2BtzAs/0PnANVQrZCfy4zs/3C+PRcqp03Z9Z+xXFHEgBOOubYQgwGZ0n0aDErIVBG98KnRY0teV+S+lj1H3/TYEtX1bjnqmnj04WPnVpCOObnZHyd11r7RYnSwkTxYZ67SIpNK2LdCAqenzFN9fwnUC/dKkC2EsHAPeDfvjH0muuECy/Gu6X/tHOY6XA6sB0pHo5Q4oG9gwVLA7jbpIG/H3CGuEyCTXcTHszw8MP3e14973nU0f/pJ8fRPjMUgecBhNFbfeEF3lP198wgMI2Q47vS2Lv+2Kb7p2+V2Xufqi1QTxCxYoIg6IM8XeefNMxxReWCIPAIEj7wRMg8SyJWifT7vi7pCuuI8AXIWoaZC+ShoDCIGLkQvWA++dxBwSpe6FevBmo+Fs+rTtZGHWCB1ZLf+Mfy+Lf/Y2fGx9ar9Nmh1vGeOoQSgOll2hAoy5kcZ84MUF4DyJDPXKf7uwXO7MqVSoRxSKPQUfxYx68Hpfo+vPnEpwpImpabFsb7y+xi6WtkyrL3KeitFnEnELgA1qEXKB8qNo3+k/YcWZ0xHJ5YeghOLjwYifxigOpZ4UZXocPvzUxK/+hYd1S5wKxH5QMxsVuCi/Q/TohjzfYattHKyWqbpi3Va1mz0T3g2qTIz8u2BTnTtuoCYMlf+/KmFzk9ZkYKW3CJh+zuNkSK52AJwbmY8ERHVWPUQOnCF0eiK+t0KjM1FOjRImJQfekeS551bwB76B52Xdr6ZIg2kDKnKe+Zr2t7SIYV16sWBz3SG7HE2/zhX8MAWEEgtWbEmbDRqwjkx+tNMTAO6FBiZkKRITcF+xiqL2iySdFc2mtsJJlLs4QW4bffxm3fNHWRohGPQh3kqR9rHWGGTaBov/lVgAtvLXKWhVkc7/4FdSxtFrQo4ymlUdfS2NFXjpdy6fz1fKXzDagR+V+DcoM5Nqzc4Xer16fQGdaRr/S5Z73KqN6D1HFKXaSOJtpxeL4oqdotOl20jUoUU4hkduohC1mU0ymLwrZMSXIlF78r37RJYrL0nsLmPWkjOfeHziZiQYpQAGJ7XZAlxXJDQaEQhKSHYo1uw66NbuNkc1yoTOp2yO64xm7s0iNsPYqJL2wYLk1pzR2tj3a/ORhM6Jhp/TGZ8o0JwtcEFGDOrYqopU+USk7Kf7nRMHzvG9axTi7hxbXyeiMD51a0hAqG1vV1os/FbqZUvtBnWUhNYSzGH29jc3MjlsADv+/bnPvcfQWQgSkWPsukklSRv3Bhwk2X83hqH5UfwflS3jO4IX70+TqVqkzZdrY5rtaLodbWbfI2Fe3WIxxu6yrW+Ggc/fvVY08SGDbWN6ze01Qa5nayVanZK7TX/vgRJaCm+tB6jJvSWXoYlwEiKbARbLUGrxS1N7/tsPGVkeVzMt8q1qmBGYncOqM3JVUEGJoDsbDnkMEgXfUGY2Ev8FRltKyHVG4MDYvA0E+5VOhOCjW43f5Mr2auETWmNJVVsDjGYZh+lhUOO9jUed/uaEA4bA5EiS4RRgKL9PYZTt/DdC7AND4cfXoABT89ifcI0v6xmBO+eYSKNamUwLtM74mIZOZic83fUsY27+hzH4KtXng8/Emrr//8jATBzBzFDjOwlZghZ87fkiv97PCYeV4wR80lgff/tx93pwcFMbypnk2SAjgurtK6ulJXs2dCzVZj9O+Itt9FLuYtvr3sm9PbniLU84cybRfDRhBQkDvBBhr+Bs3reIC4UnCboYCD93y39H6rzGAW1LymiPba0lvv27t2b9cRH5DsC8Av0bBj/0y1gvXKyqZexp+unwqbAmdIAf9jn94cQ1Bfy+3xhxCDYqnTfKpAdoKf7wOkDyO6/ugUf7CONHkqFYkiUkhffsS9uX68fPunKRIYUCp5/kAfYpRLBhF8SG1zQ7gutikGrgJ0P0kBICq331lvx5ML7ewwOhw0Oi0ALPdNs/geJtwCzgE6TNcq7O6G7dLL0ixtQMstYhUU6ZmmuTF6D86s7iu6YhWVatpxvBK3D9kI7WOrSy14q5ZZWFf1rrbY1v1L8EtesDrTuDwfDYOOX4nUHzds/rBG/WKb3qvhExNyQ9x1P8noVrJpqtwceWCYncgSYe+NnOiQkWDf4cnOB84cNX72yiwCswgsIMCsE/Odg1p4NK9qzYHV7OmxYyoQ/Av3JdeAMt4QDbWkWTuJzFoBOqUfwimUz3NrBDwnXngVd7emwYAkTVgUN2hPg3p7181J7+s8bS5g/p0HJEgLNz5iaDA5mzLnrkq49C463p8OZtFdgwqUbe/S3wd18DvyWOCkSQzrRVulE/dKJDiZeK0dXE6VfOAJe0sPKTAv0fDqZsynYVwcWOJxICnL49ydhuu6V3teH1RS5PejlDrOB4goMMwqEDQXWCM8u/JHcYd6m5CcwnOEQXpTmcJJPZJgzQgTtI2hEeAjm663EtFJ2xlJh2Z6U6dLF+rKafDeTXqpRV5vUFtBxqnXoaUYdBtRZRHZ5l7gk5S9hoHYk8zWZNFrnatPe07X9sXDa/3Y6mtP5q9PVne7ZTs//ud4RN59lN/j/OZV75F65T+6XB+RBHMLzZiCv0nQCpj20l/bRfjpAB+kQBsxO+S136Y8YqJ3L8Ojk/P1ZIvfJSBoeOr4KYBbfhmO6sY4B8wnGTgMXZ4+QnEtFXAL4c2Z/2QNcX6LF7gnbHpJ522sG9Frkt7b21AigV/+pg89NfcYN80IHYhJBLNIhDnEF/zc99+59DI03sfimH3z5Et7tlMJvXY36gacB/o8A5M7qcbtbeLKRh97CO2rnjguw70/Jyox792UUDS/0VZxceE0jfcpCfvrB4+uCknek4OT5/GpA3ySXm3v0G3MMVKJcOE0jPTPjgR9RyKk4uVMuK52e/gayaxfknUWQcflgujEnp3B/9VMC2Nx2KnYL8t7JEYSdxvuoxoj59N9qfIqADXsAB/ArYh4IHww105ABhPGUjDwsE5r7eqxLlSgf1I7RKCWp5SW1JFJiTvm5HnlZP7njbxT2+zIbO46hBLk1o8mIHBfAw7s/C3AxS+vZPPbEpsSb6uwItmE4sYzYsYzlsCo4Z/zTZL0xw60IAF+njZcA1wWAQhBFNzgvQOITm8PleaezlKBiWfWWGXkHQQLaFdD8AOWNZSgEUVSZ0QCJTzThvPW3miCtU90K5M+MOfkm/10Wmi7OpIcZPf1ykHEw2z9lfQrRRauVx42btiPX73DMzguvb58jBmQmT997W4vMT1LIMuFNGJZXrtKnr1iJXBrhFmvMA0/Fi+p4qWbzxarZqnNksD9F3d+ntBjw/2/HRQDkBIBZrLkLkiBbhRYLjWTBZLPucoNHPGdF2WZE0eaBbM+hDAcPX6kyKb8K1co6UP31qYaNTTFqts2zhbTH28MhPZQPx7tF9+qFfapv6iv6tn6sPzZ9LGr1rM+2vo1+yP/52MEYO2aN9QIh/hesjt+JvwqPwoXk7cQriXcQM4k8Yod129/BSmTls6pZ8+zv27+w/2q/Zy9NWJMz9mfIH8VnJvGpOccTHc93vNbxbp0knTydKp3R6UXnPZwlaX3p99xfsv/OfjJTmKFm9FR0OUlPLXxl4a/mf5z/Z/7j/IMUk7LS75b8TnFmNr4acz9X+sVsm5kq+9/qq/n18u/2apzIxbg8V+ZOVNxYcW/FkxWvVvxK/Qf1n9f/XP9//bOFwkJ9QemAldMrHZWBymTlUOWyyk2VSys3VO6owqvKqpqrJFXmqtVVG6reVgdXZ6qfqqHWtNbsq1lbs7nmZM39mu+1tNqmWmktXOuuXVH7RO3/64LqvHXL6p6se1D3ru7vemZ9VT2/XlOP10fql9Y/XP+xwa/B3zDYsLRha8PhhvMNzxu+sUQsHsvI8rEmWDtZO1hjrOeNRONfFwUv6mua37SlmdIsah5u3tC8rHlr82ALvWWw5Tu2L/sAe5T9iP2Jw+LYOTHOUs6DnIOc71yC28Tdw93Lvcp9zv3Ko/CqeFJeiDfNO8+7wyf41XwvP8lfzF/F38Pv4/fzB/hn+Ff49/mv+N8EdDMYgtV5gAFUQLAI8EUDaq51CpAgAAQiAMRUv/RyxL+2cyUmwq7OhEJga3IHGnfsvT33Wcey8Xmu4CGd/pcHcHnx7P3RFm8rQIIVICAiAJw6gHcdKAhhZP8RfWd5kCO7sdZ3Hy2N0LH2d6elLFmBMErhHY8bLwRPfdS8i+xHnoIUHBlYU/XzR+66a4Y/LTMXbxm/A3+Xxi8UVuWVlXf3siYU2jIeeOB06gAIj7sQuhxY2LeAzfhrtzBPK90oH8mOrwm/Pf/mNfDkg//+7xGpBcel4zEzSh4INJdIAidIZTStoEUXoLegdDBCoA6UtZGBSsmJUtKMincx1cQhuog92ivQ07NFPnN9f2nY7nDixEScH0DPiygTI+sxC7fZp55aB1zTRqYBoWhWGVSMilFggQedo0WsbxyeS97SsoUBaSRve79mqZUFyw+5xnLG2Fl4Xl+44Nod7zwn6CC5uGrrrq5BxSjYL+d4SiQG5nCbocgSvtONxGD5Au5tqVf30oynjavM7D72SEYGmhFtWsj/oqo2W89tQr0iwfKXj7/GjoCfRENpEqdMkE53igMahKUwMBUl41iSMv1zvtfTLXsGdBcF7+oYMN84qLInVpJSov0DrNen9N8qC2yHfjy4Gbq9WVujlxGweVwYhZ4C1BYKgM9FXuD0QWGvy/+IC8uZvay3eP96cOS3WdpjrilwGQaLj+P6NZq8+zwyEor1ZsQemYFf8sPwlNIHmn+u4H91Aa/Ee2XAzuy6676VLvJ33GH/QEwByILq2i7ffux/N218U+cwXANXevv7LY+1ABrbI6rBr87VaxmVp5K27LbnVGq1H9/xBJUVK6wR3WpB8LjGvCPxOE2q2w820jkfh80d75KQZW1Uzp3ed3TREgH2WkrPiOUjsvPo0p29NB3RyOjt/EEmM2Epo3b8AQ4MEzL0bg2JU+lwE+qDEILPHJ9S0Fjg0ulTvN0SWlMgBCFeQcnHBe9saupcZVgPvLkZqGsYHZkIysQgTEyKRX6dEqyce3aZ1vrlNrOg+AXs3FCcmyt7lD+pO+CAm6a4jYC50JBZQHowihMKnzzq4EUp5F1ORLhYZyJmREJMSgC3Gh8CpR8XZR8ajRb4kgkSCXSNiqMcc+BRautJ5TNnPP82Kfd1FtnPUxB/6C+hvRNRutR/ouRIkZIO4TISVlbvUwYf+MyEI8xNLMHf3N/PBIoG/y4wDan66YQG89tHU/5f7jcL3M/QMXTY850PKIBLcsGagFKlVOf91M7e3kZAWCowCwPqk3XQj8PwIZAO6nEd+rr/5AVuaem9lYCkcvwiWFsrYnTTbX6v8ZNPOv/v3DGHTPba4ZulvYSTI6EfwIEH2QN5rnTPUncVCtDQ4FyA8dlF/u4zTx9Rl68HCuG7sau5suwyNI58PAnjUm/k7UxaiDWFFiyReUq2QueLFG2ys0qermigELINTKc2TQkhmInWfPA2bSeqFNGChnI38P0kRDCm/n3WopS3MjAKa62X8Ye/22t4O4NQ6YC3AqEfCzc3/1z0qOG1ezN97e5zyEgw1qUIcafepVagq+zkNny95mMEioRwq3RrheXEZNtUvGB+2+PR9QPuQ5kZEWVy0E6RlCy1OB+sug1NojsWCInp6xPiFwrLYibz7l62PM4FM9FDExa3NLlpHmzncuhS8tsVU/W7ElEz9g57IvGhzEwd9vGTg1DS+NWFW3pFQRXoMaKbArSMKaDjf/sxS8i+hq0pZ0TYMRov2AxtVu4N3Ucl/QVkpAyYfQ+kK4V12z8n+3Qlh5bqxbY5EgZiQANUu/qhp0Z9e+763uBsgLlazp/4uiTE1oH9sre3zBB5JVh8MmM575cgK2WBGSzbZ8PHmzU2Hky9xDVaLKbHduG8UVgebSZRlSus57r/HNh7vep5rOCxlRtkKabDNsxjm6JzrDAbfPOKSMaoSDo1uFm6uc1H63aykAti9ozjw+XERohXsvw8Mtmm2976gA8NZYPCEcVj3WxAijiySah+KvgwWmlk048JG1Y+NQhzIlhN5tCjciwRk0WbCoUCOTUwwrW6Ao0u49B9kcowKHn8mp4be4cGFKBkFAlmsaq49UNjr2DWefKdYVZY0fNIoA5syOMEDZa+CGMwinYK93VV3Pi1/Vyd5+i5Rd6MC8gqrHUjJ10qIaJtyVBuLStHaStsKYElpx0OntGOe+tdfWUFE4hyYByBDDNEWWl+APnmRsmvEVsHoelCCyNoyeq6FKP0YpVAgqscJCZEp03gfrhfMBw3jWMfbhVlX66EQwVoLJRMgMvRoLUrX31j0AkrMaiDSk2xdIFmgkN6kGvq6pEcc6m6wLyGwFF9lye9thHoqtvwKdpcldiW02yknZwoU06qOxLUgW3PGqHMyTv8aCsg7VRpyk2dtwZbqbEkVMTccmQc51ukYELTQ3tu1D8JXxNhsXwPOyAapq/Os+39mUztnPJdfmZ3/aoUDvl4ijpEsJfbARiKMBZIGzA/6OAvgILRe/aDcXLWYXxbMCFRmYoAqMc1Q0Qfr2341F+1qO6ZqGPGehXJ2xt2kpAA2z8TfUURWz/m16lW7u7DD6eEty3igvPHFceY1MEss8CKdCtTE3mXMxEp1jsRW2QJlERDg6CN/Dt43FIeFI+0//vAsPfIofuLQI9mbfUFfhOkaVMf+affP+us0gdT3lXgOvQvc/uXFm8uxYr7YNbNMvvXysqK94Ex4uwjItva9a7OE4L0WUxYn/hv77l7s8GLOuegwwE2+Bw6oA5Nu7v8uoXpDzvxDn6bXRPLgLnN0uLK4b+nYZce9ceEvuksVwkCaC3OPESHwj7QsXdnJgOiHNZhCtYlnkG5sa7B3PSerD+k3WExQoC4+En47LJmxLYfhgGE3Pk1X60CW+mG+Hzlt/GLd20CD0uP5J6UW3hPFwBvCxfH+UIcWYpECLLTnQuaqlvzeBhHl051v4Xc3Dsn4CEkCVzwIg228/C8FkdjD4dmk0DO1hCbI9t1OJyIKM1/vMBbmxMCPQlBE6fz6EMdubH/+siVg/76aDBwo1GPx6XK9kSdw8rSc+WFxqby0x8lBVZgJ8fBRFhK7t+C6B0xVERnr+zOyaDzzQrngvEP9fUKWOSJy7Dbz017xTYL1FYcwo9SqLuUCUkxvwnZVqLCaGczHddLFDJXYuE34ffcVWH4PedSQquN2LN8IR5Z8upIbErZnvaW+Q5VT5hIBoIUjfcqdtT0dbrT62u9HSCuPxl/vWpnt2DMSIKWqWLo2sL9fFgCFrebsQSGT9MNv9pgWZwfVrLaJuHwK+rVD4Ma1yq2PGwN3BtAA4OOV7Bm4WQheWhEbindEJkbdjfGOoPFNEKf9hmigS89pNbZxqG6y1Jugmg6GtJJ1kR7h+i4/VzcSl5duB7AZIqQXBNVPfiao52OCGdPZydyAMePBVCe54Wvu7lTGzBhXNRYPOOJlX7U6IDLaUHrx+VOS5owChMVu/drhWIRQQZTolVZ4EIE2YosE2ghkcUuUu7kzRgtTNM56TiZLkkuFDTgBS9EQLVWQHdv8IbCOae+6w/5fB7SBSE91e2LZLipTvqL1lYwYhWLdjzElM0SLFEYil/1oWlxAN2kYabIEgzBsLc1qWpfK6v2lXNRvXbJxo4L3qAUBr3IlmoGcIDjbKl3OrqXF/NgM15HabUWDbcUDzTyUUMpXJdKXK6vKiNJ3w3EYRrVL6X9GnAjGXOoVCxYmmx0LWStmAlnFcVrm4SAgf3lCrhx1SDvXOIxHg4jpOIXhEU+A8FLNWgShyoPCgaHyotpbhfNB2RwXKIDsFbWPAe2YmHHCdhWViRhbBjfQUVi3ZBubJHOSmQ4aUIpHUKUcanOZPEk73RKSYrO95NtINeaBoQb4HZmObeWxXZzyTZzY0UQQok5NF6w/EwSsBGSDkbYUaE5ETRJFJhrjUYnyoLaWuEE5t8VETgje90xYbFRVTZ9LSvb199qOq9F5/smqECAQzas6Ka/oWjHAhjn4LPO8SZuBjikX7CZ1AD6EIFBpNDYMSO9muk8I1cOiFPAF7/IrWz/gWd73Vl8RBNhzNueNxyXykUL88WvlMK+3O0PlG27de72u4Tm4i40tbQ122Fe8F4z1neFP7/SU90Il6qLj/tV9184WI2Vbwc40wBsjS0CPqHEjhCGzjAuj32AvMtr4Sj2QlgFuZMYiKBUKq/CA78DYN0E34qrVbhN08lDdf+AFCDITR44jngq8rJwIl6QNcgmxQH0YPMqEscJ67/WyALLS8WPzONhAMaU4PAkcUa90vRK7t5ENNptnVNHFvhJOqPqP427fQX+dKnzTxyAu4V3B3DctGmC4KuS0aatUCwhJeJROLe9CsctNVJc7re9AgX1gYEOBZVUFg8XrdFrb8U5I/OTCjCOaZnI5oyTwnsRFZID5drbegQ9TsV5w++IwUL7HGRND16Z2cHJrH+YyTBpit4xjf5OatJ7VcKaI0YLh6pEErcCdaZWISKUbq95XRJB9jhn4Yekz24dy2T7GtBtDu2cd1jEWek9zbdXl8joYquBDp+Xeb0TkWHGBt+y6EDDoU0rt8IQDNtwoK9wd7h1IwdITRMaraWKKGlx41WvnX8cX9jRvQCxvArfAFwiI9OwEa86FzIcbE7o/rtGQBjiUDt4WAt1l9pDXNB+9RhK+dgEAqjaoM0Bi8vT4CXwQcgTu9erNpqL4m3gOf0xn+uNqGV2PYSuKCGcUbAT5vnpwOu2C4Yy4fLoAuI7ZlRCeDBXIzajcou5hd3S79T3WTAJvY8MKepWRcRceTDbfTMaC8RD+CWCCKTFxeqY4Zpkv270UrEmk+RYKdSIs3qFwppsJFFkht614tmRBc6aJI3a1wSZkiwEroNb9KOr6U8TdaIi6I16uV5t6JZAEZolFsMOcDRenLf5nkoB52/VK9pIb9YZuRWpdmtG/mFvS1oEhzeGSfv223aPrquvOXGnE7Mi+sH+YrlYONJbBn1IrOhstozWCSw/NeFvBLjGVURY4VnKHxSUJbUqg+HGv1Q6X/YbVWlqWan01CTGIQU9MNoJJ/EyK0ui5m9wQSUcdBB78ofG1uttcne0uP3XCLO+ODRuGuvTIzNPgEHOEuoOE/pJ8umC/83BVvdU365vaFNgbbkD8tADg85k0rAgJTRj+Sw+NtU9J1U0MP8F01gzugdCm90Txa4X64p2wuOMJYf9ZQQTxqxGcRijXYtWP5qoPn2c6YhOYGOFAT9Noe5SLhSMuRAi7gwXRAPucRuiEDSuCNo8gFzegO/ACbiCO2f0xAFBcBZHc81leEeuYkSx2O60IFgd14pa/MJr1M8vMcu9ETbU3qOS18pFcCFuhG0kgEK7w52vq++FgkGvx4G7qh6GUd5g0Of313Te2kY7qYAt52ItM6XMh1I0k1EJUdERyQfRefTqAW10WWMASG1rTEGQKFpoj6YkiTh2e2apL0UZqRdkzhgI2w3P0UO7Al1Fnj8P3o9hMiw+lXJI1AW283l0ZpYMpUok8iX1/M4auu7YLTn8Kh+q2l5JHfe9KawV5EwTZnzV4+0twpufgkXZ5dM+0kdNWu2Z0gI4CVPc+c1MhuGcaEYld0rFF36V4flFt+l13WAKDV/CxbLGv6PrDGwVq4uXLmeTG1uFPrBeENdgfsu/DVPTbK8JiuoKnlmapuof8PnW29H9zcRYAGnInYCheNzSqeefOXhKK/XVYpcHrR76zRV1qAEIgzJDwegpokRSSrnMsBVDRRSr5iXnuMm1J+HBsPho9GHUHwnHgsFI0N9CkRMl+K7UD/VXszZX53wS3AF3co+dGZjxj3aVzmpCSmHabU/zWVosNOPG671Yk+JQFbnLy7yRhgkpO01WHoZZAl92a4LH7QhFXGED5UYi71vGTBlruuWxZnJs1CkZ+3ynheMsoUTQtLKYj9wxeEN3/HoT11PHIlA+VD50XTcXA15yGMIEV9JwJcKbl6lj+ZIoZI3H0oyZytOdMBCKyJyT1gNuglusJZOUojwVqHK+UGE52jl6ZBzZLRuv82mxC2v1ytTClQmZLo6uFJumZiG3HVUzTThX9upoCbc63TxmvrVcJ53HD929kurz+1MTq+QeDyFJXVGh8vUul63N7cSHjvEajfpSP/48jCKzzIvMcVnTyKg3JemgjfkSWsL1i/n/9jzxnHNcpUi2exS5zMkIMoYhyOACSWh/L+vNklgnwzlbQLnoDiudKemcygVBkjCqY/A9lckt4L2z5AdaDQnI5PoMoE+w0g76ylP8q1cZnwvsOPDqM8KprKNEOWvkpL8t+ztXF0T29fE2cWHDlxK+YBprUarZfZKvc3uQCI2Kp92nA4/AzkUcwBd214cKxWJ+FaJXcgAFzPseWPhtKbZ7GfY0OHMfWIr7DNS3q8ESThPqbwTB2bBvxjSA/+EkC2qK2Jowc1AmmhucCXDN0rr9QltHs1568MmWt/9chmjDt2DH1waD3x2eSYYMzWBe/kmeKW7nJ9VLUOTQgo9Bh8hS0BH8MzLyK7MH53k8CPqZzBDqS0SIDd69BRCF5JDyYH/P6ACt2k6z5cI+TgAZKHlsOMaZ94Vayt2S7Pe8HIfX9g7B7reTnRQCPHfFUsnvZ1Baz0+tQ+xyrg2BL1thuLYWKiSHV0ePadV9Bi7+5VXk/buhcDLIv1NX3cAWujIy3/O9JPZMQLoEArx1Ds5dge4HcydmYAsQIm428JELnHoyE5h7choLxG0bsA93Bv9cjWx7H34Hjy/6F9wH986KpipaQu3Qhe3q7hYcTWKW2IZUmVqtLlteDNaG2uS2EvlWbYupQY0kYZoyr1bj8gQrxfEGbBKBQY5G6YeIcS45zNV8veYcsPmCRomy4qV1GaW+GEllAKTa6Z4g7u3VtFzEL4sMw7rcUQ5FXsvmHRVoZbCI5FBOc20hpUxgqi2Wc2EwinMTsUJBEKCuaiTmOnDtkIfuSrrvR73KOlsSs2o7wNNZbXdjDUoaVzWUoHJkvySdIzstYMyURIm3Rz1iM5IJDvM2gYO6UmiogIwRBYE5TKBoow2HA/s6IFr0oAs0c2wXrpJzeC4C5R8Lfezj9V7ASjxfAleygAIMOlvzThexyIu2uoTkmUEbrDTFwm1GY0IdPB2gfyczOR2mNzR4ihM2o+iW6DQcyg7bilYiPYpYf59qRFe6r007epC/ukLoIIJiQMPkeFg92IlsuvktC9Z+XF/wgrc81lqpwqHOmUNgOS8Wq4dp5YMxxjNtO6Hf//wY6H9i//kdX9sjBNoKkzBZuatCn5DdKC0/5LApUUokRaE4g1nIZnX7yl4IBZfXN6mDitTG7qbmQfghi+Ko4zACWJC7e3sbu4YBh9V6Wcrc0Ubf3ZkbNVINaWWZ0ogztnRpCUG/cbkvl/T73FC5v73p/t4T1E4UGaLMmQL5+SFjuAPu4B5Llhy1g+nH5hVV2qXvF3orxaVwecgsrrhhVVeQE4bRfC63kJFx65DFOQjbQTxCm3hsqqM1G2Fd9sjCXFolwaUxmAyPjVGc35HUxbj9L6HhKp8OgNkGR53CtfRvxthqV3/Aw0jSbZOLKMCgkTGtquXjEKSdrX6Nkni2v7t5E16rM25kOw1rRcMLiwmuB7CIdUKBHJD6IRQd4okripRb9Wy1BWDPFwu8AvMetP76HhnwnX9p3rNbQb0Bt/8f5HAlupKPRW6RWu3g6rA/aF9+0pa38ATy2ML2sFJVsYNMp5HdhkNSmJJXVw94CiSjnNwATZ9KCoVlivcttrGw5k8WUbrTau9IG6P4sY2DlVjuKv+l+oc8OO35P0HLQb83hyt6GmyBDGqerhMSgbN9uKiX799nNvn2YyVtwwghIl1a1jRzj/NaczwbRNj9KTRNNf2Ga20ixkpklbObdVU04Y6ESUoiVHEbc+kAluHrRm2tS6YwlQ3NM+HXylIoudoiDDNRedSLMnAjLkzs5dDjZVJxfGLfJ8TGoP9a0aWem/1uyqLtHxyBIdqUCGYpPTYfmwi6mAj0fQmMLeA8bls0rS0ypdNSf83P23jMd4WWGr7xDX9rLX+BAXmlN9gqA5BBmlH7NOflT/lztKnVakCfiw9yvbdQOMX5kXZ8ojc0vnhW/HB44JpAADQb4SHmAcLf/+JIOQl4Gp4++rTCZIVGMMh9MLS0VpRdOKFpGZ4wdlO1y2EvoGZHfdvq7myYrlJ/ECxCC+DI4kxJGs+QrmLMQhw6BxRmolqvu1ocXJ7lHOfI7mlwAqTL0NPyIsQhnk/DgrLb+an0AOmm6a5BksKlXhN7n7k+jR1SL4Tb+RPJmRwgRaxpDWKlbbzLtjATWhbWUZRbB6+/ah+6kIOs9p2o8hgrpRNc9r403ArOVt2rBzfCN3y+Bbnvt9KpSMQVgyyxXJbZzFaNK9VKutfKNpkGfKas7qdMTpK4KyKSPhUF/S/qW5eqbpLCFwWxZXtrGkycBvVO5dNH0oPqj/uMSdeGKglNUTMuJYN6pHi8zJCLRV37YKyJa7SrYrqEHAzJlNjTkj0TkuJ7mJrwSbNGmqgP80NaDODTn45RNr9yiSvh9qC/3j0NrwL9jmhEbo4pTf3zlIPF4+XwYNPGm+g0YI2Fm8lNjpnIdMdbkVODk00Madn4Ij98/NB8ARMoBayxdDN/mqQcx3IIRTJCiFHp44gVd/dbhz0mdrIbQMk/z0zk1U+/YcqsGb5HD47Tf27p06MJIIB9PUBJpyAomQ6HQcUywY/VBi9WA1QsGMpYDlB3yfZKHUABfTAEuzrBQGA2xmhAj5EItGOUA5dj5KE+KjuB7UWFiPWtqICZCMTZ9RsFwTVwrVsf7MddqeoBAqPCmjtuQNtdI6PsoEwYfVtujbVWcxgRRqD9G01Mq5MGOH6rYOXYYOxEEYXnp3B84EFwet+bKuBDFV1Uo54eCfGUR6ltgwUsG0qOxAUatWYQ4HAZSnMeTVCia6IY4ZZwGJjAt32Qdf7udGG2nKKSWBn9Y6ObAg54pdPMQgE4Fx6QxdY6qI/opwRtePYsvqvscTYKpmojl/wHf30RWXD3Me1LcPGEchk8DX1QrKRpGw2bh3XaOBSogi0ipuqqnDN1BLYWUJzY7CITgjuQa4fdencvfv00BeyvueRjswPibIBFnFogHtj7TsepdTBgRJkQjSsYTFjrknDYddcQZNc52HPQXt1xEHijVoQIHw4+xB4VuzaE0nJ02YDuZmFMuG0D5nzHf7WZyTe1Axh6g/FK2cLXGEB3A82jZDllIAKtn5btydIfVchRIMmLDSHi0GLsSzZDjWCJQwQrT/lwMeU3djDfrrhwWmrqDJ1eMmlC0l4PvjNpRS0UVBUkjMvZsOSlSbIoZzwCr9UkDpu8baS0jzape3Aj3NjIEUrN4lLDhHSJxYAxwbleDqnnvsrCZeNlyxSPQlszMhE6mIKdIamiGtbLgqzzD/qXsbIqZRiGzu7wqMxYMfR9qUt2YdJ+yOMJeZ28VjCtabreiQbGwGa1VuaOAKORRLddVZHAtE0n1PGwmSfCD6NtuzgOYIpm0nHAgtuPkQbrHUeqTTgJ5D5Ih7ByATYKu5f3D8SQF9nOkoA/gPHLdzAMI7ztXEcwXzP6naZCRJWH7NC07X6ZEIO0Ba+FlAAxUW0KboPfiXKOQ0laNI5EFNAhRZDRRp+myl4EoWqFshqwfEsl7dEyuUIJs+BtmQy3vYYkFmxof3+1UiOebySOxcouxNAFwDUCWspoiuD5wnTSU2jH1qmGGZZxcFs6d1ipxbzB8X6CdWDMgzCtBMWtL7UuhwGF+aZnOy2ao6C1aKAUIKIp+VglXi5S61wwruXzqlo4QjojE8/rx7r7TGdsADZDn/Daej2XPXoQkiwaEEh9JxyOtzg97PYDBAh2ygGq7A2HBZWyrvIcxgwEjs4LxqknHLhFiW40gmW3b64o+pRcDojG6fqcKZezfIGQe5OgDe5zKPOUh+XxoqnbpnGZ+g1mOuhiq8738s6gY1td+tokHsxI0LJdFoB0xTtLHpeFhJttcxA2agihY75ZK6pSAjeq6jFJcLTE1q1ajPv9w1iZ6C3hfonFcqHkCty4xFHipqRkzITsuIGl9BFAmJB4ZwgwApiVHkh9jraqcDo+J0EoTXWeLbrdQsk4mQkCOMzaUWsLnlkzEQDiJxIjKHQX5EEorKuZISDE5gyizzyyzT899SSQT7836jSQhYVOM3eR0/1MAPX4OOmwkjFGRwveO1B+r72HZHQrMWj6tfOdMpSo2tt1YIz5+UdADrvyFK5AFWTDH5Z6j58OYHvyaNGmAkXfew4eC8j/dwwEENNxYeEkBzbhXRuWTObnGIAHcESt8xahobIY6UWB5Lb43AUOJ26wzw3jXVsd93WnTYsbfbiuSJQHgHmOiWJhZnnbGFFJH5Y2inYjj0Uf+KBd+O32+wiA00pE9vlO+WOCckQBY088Wcehi1ZcI4o59YcerVjMcjCvqOMa+w7lchVfB7uNepeLDoVCybjN+3ThisTR9TrNSdJx+uEzKRyDSTT18BxZshvNTmt7uXhskSrS8JKLE3l8O2MicRKDQzmFjziya9IPOSKPxXkkji1e3y/53MwtLnyY3Jgui4LM18lu1FsfuCtxpSZomP1u6loxq1MfF/bejAClSeM9PekIh8mDc+zrhyM0jPVWCoW524/XuYo1d9fVflyMBd6yOyWCOsznrE/b/VB+clBX8/ljx3h2Mu7sTUVetm3HK5xWJVvwlK9SH6LcjCiX0w3balY4T9w5/U2Pl6LDsfqGsP4F8Txs6p60Xq7CkSHyk6GokOW0Ws3tE7TR81dG8+obITemHz4T7Aat6HOwP3vR4OveS1CREUESxTfxVt9fXrrws+d/EyjCSvHSpehNwK7QlfJxXajqIYz0ClfFSeV1C4694W3HYsLi16eLA1WsAkC15CTM73NtzK/vfvrZbS1jQJqC7nBctRrOHumEK+X7Y9uh1enKvVYO2TVltrcwudbpPIY86MFYsRDcrMylD/F1XKwwX1SDgx2GQZ65GwCyKrNlwGCHhuy2uconLRf0ua/PDbdjLaB0h8cI+BPO7y5KI+BJ/K0SKneZwXpyiyPgKP7CrR2Xls+trJxDef7+++cLBxvgIuEPi1Byoamwu1LA+ltjnMqZbi/ML0Nngnd/Mj8FzmCuqHLYaepe5YSbYCoB60B1Hr4SyILYQw8eUw7kh+GWFqWnAZ50c7wxC4ARYKQ1693nmyU/otyyH9B3QECCi3iEtDw69b546xR+LE5ZoQXwP+MDhVx/rKsQ8QN3uQ2DZi1i9xTSzyIj+Kk4BB1go1pgJfHt/xwWyuoz/ji0w31N4AmAK+DKwpx3bV4sWWKjxC9TNAVXEEXhU5sdLHAyGOcgq6LPt6aobot5rHIZcmQNhVAbHJxewaLo3NtZ5X52R6km3Sgb7USjwyQkHFNXuvnUH5DN9LIDk7Y6mvJrazZWlnaYfT73+FOvW02JF0gFhaFyObBNsVm8hCBkXiyMsav4KX+pcriZ1dSsbhiVNxQf8EmihTHnCC3NSJHHcu+kGJ7nM0VZXRUZHIxQwpS6XWIoqyudOc37q/3Urzsejca7NzpDbE779NNDBReBFnhRJ7unH38iCYqyZEHXv8g3Q9sGR71xnE9fJS5sZZX6OcRuvtkDbGvUf54PAIHcHZiV7IC+thUp3378DIBJxhZO9E7barp6r/TOAl8tKgIB9gXhDfhroZYc43prO4UaDUsQQskisjNS5H8hBz9++Kab3i2cwl+K07J8Fck5tRSe9obdryRut3vfhX34Dfz1n84XS3Fg7ncvEl3/+on/tHQkZSA38rtH8EsH2jutbqNnH+E/gAEmE9C+DM5x1MLBJXA8/7Fm0HIJFZSTrXA8/EPwQWSX7EIm7je/qi0HAUuI39yQwlfeXZPbmT/fbQYz+x/p0N7Z2b0eqCoJQeWEaw1IEWYMvmlVr/AXnQEa6OsGZaj5h4Mu4C1urAexz8wZf6da3aloaXNxI6iVq/gWp1NbMtEQRBCnt3PKTlWK+K/ufgh/L8QSglghEU5bQ6nnZwK+q0gXwC9kN3tAek9rzgdwg7u+v6TsFE4DiTxE49GNab9Z6OoGakO4VxXYTR68wsDyytOorCehMS8IzXUVFkAzg+kPwHoZj38D/72PbLMLviSBNNcGx2gP6WEgqfy00m8C/XgqlUAU/KFMO/Ksz31afuqp6WxPMILDxYHVQEmDZTwZzF0YG7RFGiD8B/r3wXCrdl12FNsoAvqe8gStZHcmlU0mQjSwSk49oaxqLJ05glCaua10vldawbVIBJqnd9ZbBrVKFyagBAzPpkRUAKGJXASZDBWAKY5Xei0fCbJpRcsHyeFFl3Kch7e/U2zxF2pdqmUfogaukegXFe1QabtYXbs0R07v4FoohD4xQKFRA11dA0m7JGwckWT3reuSJQhZNVGWiSZjkk8K+OGKHrcgB+z9X0bgDrALQwx06UhciYZDPIVLdxf7jhoiuIXyu92T8d6oCIiJGmXKd1mrASUrmGaNhOq4Ls8bSihgFPEWzFvIJacpSkEIxtmcpxVXAtM2R/nZrNeoxeQ+A2JMrxNm3Qy8DL/mujPxUKoue52UkvSkjh80LOVHSJ3HyxQ2M/znaLyNUHMZk4TzNpE4PaFyvjAGKBIZGkmBAq+HJ6L4pq6WB6dPVk48/b7bjMZeGnyYFFvPkjE9LcmuIm5/+KqSd9n4OOsieEnakzAaRrfRkrSATrAS1ukFC2bp+EIUrDuJF4AOsLreSCRokpX/71fXmHSIN2KXtmIdFh5wehPMAdznh7sJYUSgsZyJonU8rh3zJGt9aluIhiE1Gq+H8LsfVl4Qkat7r68lxUF5wG7L6zWx3Tc2cKDYJpuFGLbxN2Yd0Xn9sw+2ftchaywxnl5DFPgZX237Nm8AW1V31xP5VE4KG+Enjh/+FP6Mv8pawNlOSRiUvaclHoOmUdzMBzABmpf5CcvMpuwiruxDZL/KM7x36hOPxE6TRHSYWG3uUnhD2oSQjCAEnYn38y+3zTKNGwlYQXvXtnB8uN0CUs1pKexln2dOS4KYc221rjiMpkOf6qq+HHiRL0x01ROyKXV32iFi2jXqGMje60YmvHoS2B2KTiZfMn3r3tAdDqQkAbnE1oUzPT1pErMvzL9JCyG3Ovzxxj4ZiLM2cMgwpMasdtuXf57Eh3kaOJEVeZnZbRsd1mupzR06/7qk+yqs8g5icUaFj1rzKNHhpSfG1dc636+TMDno17dBZABYRBJGJYowtUwCrCcEgRkGKPUGXb29XWHqIRwPMQRKPSvhRvnVFvX6SfXErw237QfFitTudpLdPlyMCzR0GmpJ4POhrBXU0sFdWwWCxTBEMSJ2XIRI0lSXqXQZ3mp/0nl+6vLAE0tDGc6Vg2LK6IebhUKMUMVeITdyMHofAYoXELCBcdl0ImmWRS3P88zSpQpE7PSirBf1MCyzHtFHMl+vv1o+TSnGBBGNIYRXk7mJ07TlF3ufNgdIKLOoK449J2TpMrHl3TLG036/CycDm88wwMy650wsh8NeS6Ykk1Lr3PTcBxdVg0EAztYBLlRHWSy0W/P6aS/n7FlCU8LSAU3SvsswniBFPDXrOyB3bshquAdhOqvAY4IFTlBsj7UmOtZosiJVBK7XpiiVzCjVzeyglpdabqIH1ZQPJDhWhGrS9CDiOwIAo7pbbwzkJF9112qEEhKyjdPfO+eggCOXwmfg+++ItM9TO60n+GdyyeRNvlnn+dPjEPpSHxDNpfgAPngZ5yENREdPRoFjyiqWa1iRqmz6Vt1RbEIGklcoZMMia40K67oYzhaIsCoGVbYPigwxLl28VoXQg4lSNB2QhjHz2JSWYuFh6I/F/AnXT3ZJtQVpYdffz9XasuazAE7JCXWc1v9Zgh1oLHpwQmrvJABm1DBmcDNN29fwK7gXjtUc+/+AT2JQBofkADNEJ3FaLg2TeKFL4QQcfcWm3L9MjdPhQ7eptyQii6KUTfEGsUYa063l3W85zq0aJcdTVdW03+xw2kmrpayDCJWaHVcr2C5Wjuo9OyZkmYHlOIJafs8J5D5EkNDxDiOsmn+m+1vBMe0ayvL8yv4+IcTly/aEum9MOzkJ4S8dXD1hau+W2e2EAdbaxlf1Z4+6YO77KdBR/Cb0MFrCJQSZ1VMnhIIPO1x3nNDLOsyCM2bv6rSlWWE4lmNcbKttzVJ/F5l1O1SV3rwGlssQfFy5MUUteo4jtXQcXsMj8ISPDdm9Qgetduyj7ZISyOVQZ/yjbcNIukG2VuNSWKWuWgarW+A6qPVazvbz6jVbqVvf3HM4iqGlHEkch7PUl5mcKgjRqExZqb7URUhke8ZJmZO3+7BW4LXV4kmS+M3sb6qj3VAhYzg/ikWhUjCuPd5GOVU+Meysbxb6nc1xvUaroSJllszzTCxdcT+NNvI6SjIRkXgySEZnt8BN1/UARzH6tYEY5T+qIDDiM08NlmDihSit+YfPpgSsRjyYUdB/TDSxeAXqaFJJN9gt5BoIRxghkMaVx4FN00ddDhOxFwwHQaBwDPuc7ffXR90RwGyyvUW8aG4X2u0lL7wVCoZMYyAEplFxT9+uk7lN6h0H0p89zhcFA05sPLuG1iH7t1UPVHhHKFHd0D4RpRtKUOAh6CxR5dvuViCZqRyU5iDIg/C4Fo9DlUvfI4y25/P8pu4VQIvBOiWua3oJniSTi/rirvjwzs7G2adTpbJsuMCuRpXCCfI7bfpa7eo4sxjsR5BcqnOYJIHeuDSfoHx7qWuEoP2hXNKrzNG34uTFdvGpcmXL40vHsdlchzDEN5azxpH4UTVy1vS72cXwF1fC39BuLEXxWk9a9VvaK4dzQfWwMjSnv6lNuZg+JgJIm3uU1lqW63zpyvfdr+Lu3cCGiJ4tFtyV5Ii2v5CR00QM9ZmlbUok4BcSEHiJB58u2D9HAx334GP+Ng0zMDedQS9GO77lAo58qwiG3yRauYSxs8ilW2I3d0eAqbRQ9Su5sjB+6IrrLHpKkgpgwZzOpqDZeq8h8vUd4sqVhjW4EgPKdR3dBH/dPsaumoYreXkBIPGk88/GQC8uKunrw661FEEZyNVkNKBym7fBnMaY6T8dZpNtgM3PW0XOAgIncVAUikZ5xYeU71mIRTcus7egZyUYY0IB8ZbsvSZ9sbBy+zzKl7hf917qvoQtuPFLzk1RcgMFYbxVtxCLc+/fvnKBufNJIPt7I4AxgPltGiHt6PSnpongfwNozbZhRbUT9jKQ/U6wGiygJA1A8xujoOQtTxQeP4DY0ZwXWN4wQ8LP4TxUjH2NGecydxLN8+iJbDvmh8+d64NHT0eVtsHCq3kjXV2nItTHOnienzIYlkU7GGN+HnNxHU8/KtFCTCqR1OUshIrIFdglKmpMx7O/6jiTMd1QW5h+S8hdmA+heSbbL68r/pnt1ilbgm1di376NKpYpJa2MqCoJOzgSXjI3bof+o0nM2oPU6oR4oUqUVj6yT1P9Lvn1ivPuwJ65e/eesc94jtuvenKJm76QPz3nZgWHQyKNBplqC8GOx3i+8Nw/DRiR3Vr77gBR3IlXK2LrsZEZ/kR8+NTbFDDILwOpoL5HHeDRgx7ggKJm8H4ERwPumAcBLvKw7q8beoYiJtIHjfOMGjuNJtWaA59frpgNfcn4qnglbgoZ/VF1J31auiyAykT9LX7dlx3qA9KS2y5yz/ua1mefxLv8RLENE+qwXg0rqNO07cvCVXKMeuQCVB44ZkWHZ8yBcSLklJi+Q75a64u/XHw5APqYbCPmR06xkUuBQyUh/TIqhdN7shDpQxqFuDMf7+EgjQgE66xdxkP5UsNfqqxTuT2Tm3x7Gl8sMEdVA8Q+fE5ffHJnwWaQn2SENuuuMkpqmY/FG0OHMle8WCTPzigjAiCEPSdpE7zu4rHJbXuCRaaUJ4kZJG01/OI9E4FNMzYU8Ie2mbNczMB3B2rOxB5yNlznrjeAeEI0B5ySKm3Ot7C5+M5TRtNnjazbWcmZalO5MDzDxs2dDXi+qY0CTgU/ZSMDZsCZn1XFsO6xFs3nYfaA/RBn3i0Z/m15FVmmvGxrKqKU6FhmJaF4yI6YllOEMQmDM9jsoUz1DbZCaeBmb6O6YrgE2sVNXSrHhdOCqufpHhfY/b2En8uSXS/dF0cDETiXlAQbLmjyBKP0b25Y58BPXER0pAuVFchSgQRIjgumlkNc2gFH50TS7Tym6KrtrR/0Q3umrxYNuyQVBLcii7KGoZt6nIhsazxhKXD6biGAbwT4eHYV0CbddBA4w0OdMIfqYYnXKImtbe8TtdZnmiiJU1bLBMlzQiwhMikZPVIWZQ/PbB6MzawBSsVUeDMsvlrQvJQ3j5Ot007xIx/twxD6zswno3mcDgxQ/Og3dv/O4FeuHtrlJPcaUeEGjL89RpB5H4mcvOaiPr9Lf0OdaVAanuPiiplXvcIxGG1374YmWzT2jSIqnFk+Ed7bfOyRny5BZ8H81f/cOAnMa4OLMUgA1/F4AONGP7ACjDVfSDazM2FMhCIiWYSQ8hw3/cYKNEVdOUWgQDfPWP51/jWU7n63yyOvwHgl2ceb19c+K/5b6XntDzHrJkBdBgABP31sOacVpX+e6hFVeMK5ycJWa3j0UfOevSi1S7hdup3NPVX7FsH0CglSK0JIIxTHnT+khRD+mkXA+UUTs0ggKxGU6jUBo6oXy/Wj9hLA1W2emD0w/gaxkb9eq/Go2Swax9Rzj2AoGG4VaXBLdX0eFCRSMoaebatBIknppo1QDxMi+FUll6UFWfLg4gxSY1QjNRjDw61FYXyU4GKmpgUSG2A/JllCfXHhXPtpJ0IVp5GFfNyFVGSzXjU9NGxqhphc7lJheFQhngo/C61A2XNROvWh/DIYmTZosvSB3FOi11VjLJyfZWPtCoQW8oGQWmQBURJKIQL5DCFY+IUYXVTp3Qh842R04lEGg6RZMsVwvK8JQ2pmxRZif7uWWRJPUTQOBMu6/E3mJXMOQ3fYYzcYO8S58mXxAbN6dLlLbc5o1gOyCOePYHdWz+e6FNkGeu1lC4ntuQq+nTrVWHfHT72ZLlpB9ptKhoYrpS1mFeO/UwX36X0kZch1olgDU4pi/2hvdDmcbunW483LUFWCepZ4tGUTY34jNaMJvuQu0mWKJnHAI1+yXI5ierTdYeQHb7sUwWyYpD4fr4kziVxdmUlFqx8JkV/tbmWc9hjfwL2Yzcer+72+aQ1TyGfIvCwFDkB/zWucIGA86nDk4YKGZuWf9WGZIFDAyYAb5U4VQhRPIXhFKZwjrmhKMQZBFX2gSbb1nC4R70JApgffyWAEW+ljyBWEEq+MoD0TYkgvFGGCN2oEVt7AjKquwmSwDaqjBHZraTw9CkTJFoVCUODMkUgT5nBl6DMkXJXFhDkyhIhIawk8V2sIQBXKFMqk1aYKt22RKFsIXK5smDt+Sdk1hQnI3kbpE5thUxwWXqYHGKkPApjcxxvO0sVIsrHliIKOU+rVupHSjhytvkKKMZ4rMf8CGrsEpugwJ7Uxs6ZcmXhrDH6y1Xy5sBllnM9nDe3aVU1VxNcebCi+PQK+eo2Ti6b6kbbCokRFaaw3JKcWg725MhxN+RDJexDaZwAkWacNUZmD5WZAPOd9SpWLiU5c5RWV+TKc66OsMExXlumqGCyL1r9VLfElK1CI00vaw/nUyi4dbUsCtkvxRYHNSut22RKJLGP29hrAzM+0vQGZ3+w8wG2O58ojMmyS7bdFrFkJYe1t2RynXPBRTZs2ZG75LIrrrIP3l+dn57H2TXX5btpsT32cvGRK7ee7PCtKAp8vHjzse9NW0yh56L0xaU2ChKsTIh3QpU3on22sH7ifPMdVWrUJh+qRYWBaD3guV7qxKnXqEmDTebYJ94nCWZI1G2mJM1a/GKuZClSaXxw1KzMhSGnk4D1+sIEvR75VPqz82FGJCEQC7GRzhZj/WtXV756CtRXqIEiDRVrpERjpZpIaqqZ5lpoqZXWHDfpT98j00Zb7ZRrr0IHHcHjpLMuuqKLy5jUDhRbmNnsrE46aPimx013ePY7wB8LW5oMvlSGjTjokAGH/aHfSadQEfHQUy+9McfUpUOvHr+aFx+VpHujzQn0TKPdChyffTGIZMrEUpm28sOIr9NVCQmLiGrRqk27mLgOnbokJFkgwHx3PXLPfY9TM2oOlBhJT6QLxgd7xGI5JJaJJfN7RP1DyX7a45hLtkllKpaUw/My8Yxom9R6543Fx5aeR/TJYGTuofT7jWXmDA2m756xyWzm7Z7uxffcvdYV354Jfo32TNk735xd7e12DfYMzny9+sJ2zwuWCmEWBGHmB4lAVgBhLwv7FwuwQ31pC5YCHBRAAhDcHAgAIKk95Y6RilXieKJYDGuiUk/Ge3JEFVFlVOWq5XtB4qbcklP32SR+z/ecmD4hC1n70ILKKLdyL4G95M4h0yd/JxCIrhvh4IA7C/c7mOtTjcaqnyj01bCUh+1qnSV3zm4du3P2bdjJP3guwdzukfexk+PD8yP2N5i98J4Qq7Gsav6xIo9fyA4kPKlkMxLuolJPGV8Gmj/W05+6m0telBsa6ttNYpBjC1NDY3tHXHVbkKr8ETJ1oVS0gv9gq+1iSywHTbIO9GwYeTXv/u5eynYA") format("woff2");font-style:normal;font-weight:100 900;font-display:swap;unicode-range:U+0000-00FF,U+2000-206F}
        .dsh-bots{--dsw-corner-shape:round;--bot-accent:currentColor;--bot-line:color-mix(in srgb,currentColor 13%,transparent);--bot-tint:color-mix(in srgb,currentColor 6%,transparent);box-sizing:border-box;width:100%;height:100%;max-width:none;max-height:none;min-width:0;margin:0;padding:42px 18px 14px;border:0;background:Canvas;color:CanvasText;font:inherit;container-type:inline-size}
        .dsh-bots::backdrop{background:Canvas}
        .dsh-bots header{display:flex;align-items:center;justify-content:space-between;gap:16px}
        .dsh-bots .bots-hero{padding:0 0 10px;border-bottom:1px solid var(--bot-line)}
        .dsh-bots .bots-title{display:flex;align-items:center;gap:12px}
        .dsh-bots .bots-title .bots-icon{width:28px;height:28px;border-radius:8px;margin:0}
        .dsh-bots .bots-nav{display:flex;gap:6px;flex-wrap:wrap;margin:9px 0 12px}
        .dsh-bots .bots-nav button{border-color:transparent;margin:0}
        .dsh-bots .bots-nav button[aria-pressed=true]{border-color:var(--bot-line)}
        .dsh-bots .bots-workspace{display:grid;grid-template-columns:minmax(200px,28%) minmax(0,1fr);border:1px solid var(--bot-line);border-radius:9px;height:clamp(340px,calc(100dvh - 142px),900px);overflow:hidden}
        .dsh-bots .bots-list{padding:6px 7px;border-right:1px solid var(--bot-line);min-width:0;overflow:auto;background:color-mix(in srgb,currentColor 2.5%,transparent)}
        .dsh-bots .bots-list button{display:flex;align-items:center;gap:9px;width:100%;margin:2px 0;padding:7px;border-color:transparent;text-align:left}
        .dsh-bots .bots-list button[aria-current=true]{border-color:transparent;background:color-mix(in srgb,currentColor 9%,transparent)}
        .dsh-bots .bots-list .bots-icon{width:33px;height:33px;flex:none;margin:0;border-radius:10px}
        .dsh-bots .bots-team-header{margin:0 0 12px}
        .dsh-bots .bots-team-conversation{--bot-send-fill:#f5f5f5;--bot-send-ink:#121212;--bot-message-fill:#3b3b3b}
        .dsh-bots .bots-team-rail-heading{margin:12px 8px 4px;font-size:12px;line-height:20px;color:color-mix(in srgb,currentColor 70%,transparent)}
        .dsh-bots [data-rail-compact] .bots-team-rail-heading{display:none}
        .dsh-bots .bots-team-reply{margin:8px 0 15px}
        .dsh-bots .bots-team-reply-author{display:flex;align-items:center;gap:6px;color:var(--bots-sender-ink,#aaa);font-size:12px;line-height:16px;margin:0 4px 3px}
        .dsh-bots .bots-team-reply-author strong{min-width:0;overflow-wrap:anywhere;font-weight:500;letter-spacing:.01em;-webkit-font-smoothing:antialiased}
        .dsh-bots .bots-chat-workspace .bots-team-turn .bots-message-user{margin-left:auto}
        .dsh-bots .bots-team-turn-actions{display:flex;flex-wrap:wrap;gap:6px}
        .dsh-bots .bots-team-chat-title{box-sizing:border-box;margin:0 auto;max-inline-size:100%;white-space:nowrap}
        .dsh-bots .bots-team-faces{position:relative;display:block;flex:none}
        .dsh-bots .bots-team-faces > span{position:absolute;display:flex;border-radius:24%;box-shadow:0 0 0 1px var(--bots-face-seam,#121212)}
        .dsh-bots .bots-team-faces > .bots-team-fallback{inset:0;align-items:center;justify-content:center;box-shadow:none;opacity:.65}
        .dsh-bots .bots-team-fallback svg{width:66%;height:66%}
        .dsh-bots .bots-row-text{display:grid;gap:2px;min-width:0}
        .dsh-bots .bots-row-text>*{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .dsh-bots .bots-detail{min-width:0;min-height:0;padding:18px;display:flex;flex-direction:column;overflow:auto}
        .dsh-bots .bots-detail>header{align-items:first baseline;border-bottom:1px solid var(--bot-line);padding-bottom:12px}
        .dsh-bots .bots-detail>header details{flex:none}
        .dsh-bots .bots-detail>details>summary{cursor:pointer;margin:10px 0}
        .dsh-bots .bots-conversation{display:flex;flex:1;flex-direction:column;min-height:180px}
        .dsh-bots .bots-transcript{flex:1;min-height:0;overflow:auto;padding-right:4px}
        .dsh-bots .bots-conversation .bots-turn{border:0;padding:0;margin:16px 0}
        .dsh-bots .bots-turn p{padding:9px 12px;margin:5px 0;max-width:90%;width:fit-content;border-radius:10px}
        .dsh-bots .bots-turn p:first-child{margin-left:auto;background:var(--bot-tint)}
        .dsh-bots .bots-turn p:last-child{background:color-mix(in srgb,currentColor 5%,transparent)}
        .dsh-bots .bots-composer{padding:10px;margin-bottom:0}
        .dsh-bots .bots-composer label{margin:0 0 7px}
        .dsh-bots .bots-composer textarea{min-height:58px}
        @media(max-width:720px){.dsh-bots .bots-workspace{grid-template-columns:1fr;grid-template-rows:auto minmax(260px,1fr);height:auto}.dsh-bots .bots-list{border-right:0;border-bottom:1px solid var(--bot-line);max-height:220px;overflow:auto}}
        .dsh-bots h1{font-size:19px;line-height:1.25;letter-spacing:-.025em;margin:0}
        .dsh-bots h2{font-size:18px;margin:0}.dsh-bots header p,.dsh-bots small{opacity:.74}
        .dsh-bots form,.dsh-bots article,.dsh-bots .bots-empty{border:1px solid var(--bot-line);border-radius:16px;padding:20px;margin:16px 0;overflow-wrap:anywhere}
        .dsh-bots .bots-dialog{box-sizing:border-box;width:min(440px,calc(100vw - 32px));max-height:calc(100dvh - 32px);overflow:hidden;padding:0;color:#f2f2f2;background:#121212;color-scheme:dark;border:1px solid transparent;border-radius:14px;--bot-line:#3b3b3b}
        .dsh-bots .bots-dialog::backdrop{background:#000b}
        .dsh-bots form.bots-create{display:flex;flex-direction:column;max-height:calc(100dvh - 34px);margin:0;padding:0;border:0}
        .dsh-bots .bots-create-heading{display:flex;align-items:center;position:relative;justify-content:space-between;flex:none;padding:26px 52px 6px 24px}
        .dsh-bots .bots-create-heading h2{margin:0;font-size:15px;font-weight:500;line-height:22px}
        .dsh-bots .bots-create-body{min-height:0;overflow:auto;padding:18px 24px 12px;overscroll-behavior:contain}
        .dsh-bots .bots-create-close{position:absolute;top:16px;right:16px;display:grid;place-items:center;width:32px;height:32px;border-radius:50%;padding:0}
        .dsh-bots .bots-identity{display:grid;justify-items:center;gap:20px;margin:0 0 20px}
        .dsh-bots .bots-bot-create-dialog{max-width:calc(100vw - 32px)}
        .dsh-bots .bots-create-name{width:100%;box-sizing:border-box;padding:5px;border-radius:12px;background:#1a1a1a}
        .dsh-bots .bots-identity .bots-create-name input{width:100%;box-sizing:border-box;min-width:0;border-color:transparent;background:#242424;font-size:13px;height:34px}
        .dsh-bots .bots-avatar-options{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 16px;padding:8px;border:1px solid var(--bot-line);border-radius:12px}
        .dsh-bots .bots-avatar-options legend{padding:0 6px;color:#bdbdbd;font-size:12px}
        .dsh-bots .bots-avatar-options label{position:relative;display:grid;justify-items:center;gap:4px;min-width:64px;padding:5px;margin:0;border-radius:8px;cursor:pointer;font-size:12px}
        .dsh-bots .bots-avatar-options label:is(:hover,:has(input:checked)){background:#343434}
        .dsh-bots .bots-avatar-options label:has(input:focus-visible){outline:2px solid currentColor}
        .dsh-bots .bots-avatar-options[data-avatar-colours] label{min-width:32px;padding:4px}
        .dsh-bots .bots-avatar-swatch{display:grid;place-items:center;width:24px;height:24px;border-radius:50%;color:#121212;font-size:15px}
        .dsh-bots .bots-avatar-shapes label{min-width:34px;padding:3px}
        .dsh-bots .bots-create .bots-avatar-options{justify-content:center;column-gap:8px;row-gap:4px;min-width:0;padding:6px 0}
        .dsh-bots .bots-create .bots-avatar-shapes{display:grid;grid-template-columns:repeat(4,minmax(0,48px))}
        .dsh-bots .bots-create .bots-avatar-shapes label{display:grid;place-items:center;min-width:0;height:48px;padding:0}
        .dsh-bots :is(.bots-create,.bots-avatar-editor) .bots-avatar-shapes label:is(:hover,:has(input:checked)){background:transparent}
        .dsh-bots :is(.bots-create,.bots-avatar-editor) .bots-avatar-shapes label:has(input:focus-visible){outline:none}
        .dsh-bots .bots-avatar-outline{position:absolute;inset:0;margin:auto;width:36px;height:36px;border-radius:24%;outline:1px solid currentColor;outline-offset:3px;pointer-events:none;opacity:0}
        .dsh-bots .bots-avatar-shapes label:hover .bots-avatar-outline{opacity:.12}
        .dsh-bots .bots-avatar-shapes label:has(input:is(:checked,:focus-visible)) .bots-avatar-outline{opacity:.24}
        @media(forced-colors:active){
          .dsh-bots .bots-avatar-shapes label:has(input:checked) .bots-avatar-outline{outline-color:Highlight;opacity:1}
          .dsh-bots :is(.bots-create,.bots-avatar-editor) .bots-avatar-shapes label:has(input:focus-visible){outline:2px solid Highlight}
        }
        .dsh-bots .bots-create [data-avatar-colours]{display:grid;grid-template-columns:repeat(5,minmax(0,32px));gap:8px;padding:8px 0}
        .dsh-bots .bots-create [data-avatar-colours] label{display:grid;place-items:center;min-width:0;height:32px;padding:0;border-radius:50%;background:transparent}
        .dsh-bots .bots-create [data-avatar-colours] label:has(input:checked) .bots-avatar-swatch{box-shadow:0 0 0 3px #202020,0 0 0 4px #f5f5f53d}
        .dsh-bots .bots-avatar-options input{position:absolute;opacity:0;width:1px;height:1px}
        .dsh-bots .bots-create textarea{display:block;min-height:98px;padding:11px 13px;background:#242424;border-color:var(--bot-line)}
        .dsh-bots .bots-create footer{display:flex;align-items:center;justify-content:flex-end;flex:none;gap:8px;padding:4px 24px 20px}
        @media(max-height:740px){
          .dsh-bots .bots-create > .bots-create-body{padding-block:10px 8px}
          .dsh-bots .bots-create .bots-identity{gap:12px;margin-bottom:12px}
          .dsh-bots .bots-create textarea{min-height:72px}
        }
        .dsh-bots .bots-create footer button{height:32px;min-height:32px;min-width:64px;padding:0 12px;margin:0;border-radius:8px;font-size:13px}
        .dsh-bots .bots-create footer .bots-primary{display:inline-flex;align-items:center;justify-content:center;gap:7px;white-space:nowrap}
        .dsh-bots .bots-create footer .bots-template-select{width:auto;min-width:0;max-width:104px;height:32px;margin:0;padding:0 6px;border-radius:999px;font-size:12px}
        @media(max-width:380px){.dsh-bots .bots-create footer{flex-wrap:wrap}}
        .dsh-bots .bots-create footer kbd{padding:0 4px;border:1px solid currentColor;border-radius:4px;font:inherit;font-size:10px;line-height:16px;opacity:.65}
        .dsh-bots .bots-create footer .bots-create-team-link{margin-inline-end:auto;padding:0;border:0;background:transparent;color:#aaa;text-align:start}
        .dsh-bots .bots-create footer .bots-create-team-link:hover:not(:disabled){background:transparent;color:#f2f2f2}
        .dsh-bots .bots-create .bots-primary,.dsh-bots .bots-create .bots-primary:hover:not(:disabled){color:#191919;background:#f2f2f2;border-color:#f2f2f2}
        .dsh-bots .bots-dialog:not(.bots-team-dialog) .bots-create-heading{padding-inline-start:34px}
        .dsh-bots .bots-dialog:not(.bots-team-dialog) .bots-create-close{top:10px;right:10px;border-color:transparent}
        .dsh-bots .bots-bot-create-dialog .bots-create-close{color:color-mix(in srgb,currentColor 56%,transparent);background:transparent}
        .dsh-bots .bots-bot-create-dialog .bots-create-close:hover{color:inherit;background:color-mix(in srgb,currentColor 11%,transparent)}
        .dsh-bots .bots-bot-create-dialog .bots-create-close svg{width:14px;height:14px}
        .dsh-bots .bots-dialog:not(.bots-team-dialog) .bots-avatar-options{border-color:transparent;background:#1a1a1a}
        .dsh-bots .bots-dialog:not(.bots-team-dialog) .bots-create footer button:not(.bots-create-team-link){border-radius:999px}
        @media(max-height:680px){
          .dsh-bots .bots-dialog:not(.bots-team-dialog) .bots-create .bots-avatar-options{margin-bottom:8px}
          .dsh-bots .bots-create .bots-avatar-shapes label{height:42px}
          .dsh-bots .bots-create [data-avatar-colours]{row-gap:4px;padding-block:4px}
          .dsh-bots .bots-dialog:not(.bots-team-dialog) .bots-create textarea{min-height:56px}
          .dsh-bots .bots-dialog:not(.bots-team-dialog) .bots-create :is(.bots-fields label,.bots-create-body > label){margin-block:7px}
          .dsh-bots .bots-bot-create-dialog .bots-identity{margin-bottom:6px}
          .dsh-bots .bots-bot-create-dialog .bots-avatar-options{margin-bottom:4px}
          .dsh-bots .bots-bot-create-dialog .bots-fields label{margin:4px 0 0;gap:4px;font-size:13px}
          .dsh-bots .bots-bot-create-dialog .bots-fields select{height:34px;margin:0;padding-block:0;font-size:13px}
        }
        .dsh-bots .bots-create select{background:#242424;border-color:var(--bot-line)}
        .dsh-bots .bots-create .bots-identity input:focus-visible{outline:none}
        .dsh-bots .bots-dialog[data-keyboard-nav] .bots-identity input:focus-visible{outline:1px solid #898989;outline-offset:2px}
        .dsh-bots .bots-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
        @media(max-width:580px){.dsh-bots .bots-fields{grid-template-columns:1fr;gap:0}.dsh-bots .bots-hero{align-items:flex-start;flex-direction:column}}
        @media (min-width:340px) and (max-width:580px){
          .dsh-bots .bots-create .bots-fields{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
          .dsh-bots .bots-create .bots-fields label{min-width:0}
        }
        @media (max-width:580px) and (max-height:680px){
          .dsh-bots .bots-create .bots-identity .bots-mascot{width:64px!important;height:64px!important}
          .dsh-bots .bots-create .bots-identity{gap:8px;margin-bottom:8px}
        }
        .dsh-bots .bots-empty{text-align:center;padding:36px 24px;background:var(--bot-tint)}
        .dsh-bots .bots-icon{display:inline-grid;place-items:center;width:42px;height:42px;border-radius:14px;background:var(--bot-tint);color:var(--bot-accent);margin-bottom:14px}
        .dsh-bots label{display:grid;gap:6px;margin:12px 0;font-weight:550}
        .dsh-bots input,.dsh-bots select,.dsh-bots textarea,.dsh-bots button{box-sizing:border-box;font:inherit;padding:9px 12px;border-radius:9px;border:1px solid var(--bot-line);color:inherit;background:transparent}
        .dsh-bots input,.dsh-bots select,.dsh-bots textarea{width:100%;background:color-mix(in srgb,Canvas 72%,transparent)}
        .dsh-bots .bots-team-dialog{width:min(360px,calc(100vw - 32px));max-width:calc(100vw - 32px)}
        .dsh-bots .bots-team-dialog .bots-create-heading{padding:16px 52px 6px 34px}
        .dsh-bots .bots-team-dialog .bots-create-heading h2{width:100%;min-height:28px;padding-top:6px;box-sizing:border-box}
        .dsh-bots .bots-team-dialog .bots-create-close{right:12px;border:0;background:transparent;opacity:.65}
        .dsh-bots .bots-team-dialog .bots-create-close:hover{background:color-mix(in srgb,currentColor 11%,transparent);opacity:1}
        .dsh-bots .bots-team-dialog .bots-create-close svg{width:14px;height:14px}
        .dsh-bots .bots-team-dialog .bots-create-body{padding-top:10px;padding-bottom:5px}
        .dsh-bots .bots-team-dialog footer{padding-top:12px}
        .dsh-bots .bots-team-dialog .bots-team-name,.dsh-bots .bots-team-members legend{margin:0;color:var(--bots-picker-muted,#aaa);font-size:13px;font-weight:400}
        .dsh-bots .bots-team-name input{height:32px;padding:0 9px}
        .dsh-bots .bots-team-name>span{padding-inline-start:12px}
        .dsh-bots .bots-team-members legend{padding-inline-start:4px}
        .dsh-bots .bots-team-members{min-width:0;margin:17px 0 0;padding:4px 5px;border:0}
        .dsh-bots .bots-team-picker{display:flex;flex-direction:column;max-height:256px;overflow:auto;scrollbar-width:none}
        .dsh-bots .bots-team-members[data-fade-top] .bots-team-picker{mask-image:linear-gradient(to bottom,transparent,#000 32px)}
        .dsh-bots .bots-team-members[data-fade-bottom] .bots-team-picker{mask-image:linear-gradient(to bottom,#000 calc(100% - 32px),transparent)}
        .dsh-bots .bots-team-members[data-fade-top][data-fade-bottom] .bots-team-picker{mask-image:linear-gradient(to bottom,transparent,#000 32px,#000 calc(100% - 32px),transparent)}
        .dsh-bots .bots-team-picker label{box-sizing:border-box;position:relative;display:grid;grid-template-columns:20px minmax(0,1fr) 12px;align-items:center;gap:8px;flex:none;height:32px;margin:0;padding:5px 8px;border-radius:8px;font-size:13px;font-weight:400;cursor:pointer}
        .dsh-bots .bots-team-picker label:not(:has(:disabled)):hover{background:color-mix(in srgb,currentColor 4%,transparent)}
        .dsh-bots .bots-team-picker label:not(:has(:disabled)):active{background:color-mix(in srgb,currentColor 5%,transparent)}
        .dsh-bots .bots-team-picker label:has(:focus-visible){outline:2px solid var(--bot-accent);outline-offset:-2px}
        .dsh-bots .bots-team-picker label:has(:disabled){cursor:default;opacity:.5}
        .dsh-bots .bots-team-picker input{position:absolute;inset-block-start:50%;inset-inline-start:0;width:1px;height:1px;opacity:0;scroll-margin-block:32px}
        .dsh-bots .bots-team-picker .bots-mascot{justify-self:center}
        .dsh-bots .bots-team-picker label>span:nth-last-child(2){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .dsh-bots .bots-team-check{visibility:hidden;display:grid;place-items:center}
        .dsh-bots .bots-team-check svg{width:12px;height:12px}
        .dsh-bots .bots-team-picker label:has(:checked) .bots-team-check{visibility:visible}
        .dsh-bots .bots-team-members p{margin:4px;color:var(--bots-picker-muted,#aaa);font-size:13px}
        .dsh-bots .bots-team-members .bots-team-member-hint{margin:8px -1px 0;line-height:18px}
        .dsh-bots .bots-team-dialog footer button{min-width:0;border:0;border-radius:999px;font-size:14px;font-weight:400;line-height:20px;letter-spacing:.01em}
        .dsh-bots .bots-team-dialog footer button:not(.bots-primary){background:color-mix(in srgb,currentColor 6%,transparent)}
        .dsh-bots .bots-team-dialog footer button:not(.bots-primary):hover:not(:disabled){background:color-mix(in srgb,currentColor 10%,transparent)}
        .dsh-bots .bots-team-dialog footer .bots-primary{min-width:min(112px,50%);white-space:nowrap}
        .dsh-bots .bots-team-dialog footer .bots-primary:disabled{background:var(--bots-team-disabled-bg,#ffffff26);color:var(--bots-team-disabled-ink,#ffffff4d);opacity:1}
        .dsh-bots .bots-team-dialog footer .bots-primary:hover:not(:disabled){background:var(--bots-team-primary-hover,#dedede)}

        .dsh-bots textarea{min-height:80px;resize:vertical}.dsh-bots option{color:CanvasText;background:Canvas}
        .dsh-bots :focus-visible{outline:2px solid var(--bot-accent);outline-offset:2px}
        .dsh-bots button{cursor:pointer;transition:background-color .16s ease,border-color .16s ease}
        .dsh-bots button:hover:not(:disabled){background:var(--bot-tint);border-color:var(--bot-accent)}
        .dsh-bots .bots-primary,.dsh-bots .bots-primary:hover:not(:disabled){background:CanvasText;color:Canvas;border-color:CanvasText;font-weight:650}
        .dsh-bots button:disabled{cursor:default;opacity:.5}.dsh-bots button+button{margin-left:8px}
        .dsh-bots [aria-pressed=true]{border-color:var(--bot-accent);background:var(--bot-tint)}
        .dsh-bots [role=alert]{padding:12px;border-radius:9px;background:color-mix(in srgb,#e65a4f 15%,transparent)}
        .dsh-bots .bots-chat-workspace{--bots-chat-column-max:960px;position:relative;height:max(250px,calc(100dvh - 94px));grid-template-rows:minmax(0,1fr);grid-template-columns:var(--bots-rail-width) minmax(0,1fr) minmax(0,0px);border-radius:12px}
        .dsh-bots .bots-chat-workspace.bots-inspecting{grid-template-columns:var(--bots-rail-width) minmax(0,1fr) minmax(0,var(--bots-panel-width))}
        .dsh-bots .bots-chat-workspace .bots-list{display:flex;flex-direction:column;padding:12px 8px;background:color-mix(in srgb,currentColor 3.5%,transparent)}
        .dsh-bots .bots-search{order:-1;margin:0 0 8px;padding:7px 9px;font-size:12px}
        .dsh-bots .bots-no-results{padding:4px 7px;opacity:.66;font-size:12px}
        .dsh-bots .bots-chat-workspace .bots-list button{flex:none}
        .dsh-bots .bots-face{background:none}
        .dsh-bots .bots-mascot{flex:none;vertical-align:middle}
        .dsh-bots .bots-working-faces{display:inline-flex;align-items:center;flex:none}
        .dsh-bots .bots-working-faces > .bots-mascot{border-radius:24%;box-shadow:0 0 0 1px var(--bots-face-seam,#121212)}
        .dsh-bots .bots-working-faces > .bots-mascot + .bots-mascot{margin-inline-start:-6px}
        .dsh-bots .bots-working-overflow{position:relative;z-index:1;margin-inline-start:-3px;padding:2px 4px;border-radius:999px;background:var(--bots-face-seam,#121212);font-size:11px}
        .dsh-bots .bots-mascot-progress{box-sizing:border-box;display:flex;align-items:center;min-height:36px;gap:8.5px;padding-inline:8px;font-size:13px;line-height:21px}
        .dsh-bots .bots-working-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-mascot-progress{animation:dsh-progress-in 140ms ease-out both}
        }
        @keyframes dsh-progress-in{from{opacity:0;transform:translateY(2px)}}
        @media(prefers-reduced-motion:no-preference) and (forced-colors:none){
          .dsh-bots .bots-working-label{
            background:linear-gradient(100deg,color-mix(in srgb,currentColor 68%,transparent) 38%,currentColor 50%,color-mix(in srgb,currentColor 68%,transparent) 62%) 150% 0 / 300% 100%;
            background-clip:text;-webkit-text-fill-color:transparent;animation:dsh-working-sheen 1.8s linear infinite
          }
        }
        @keyframes dsh-working-sheen{to{background-position:-50% 0}}
        .dsh-bots .bots-chat-header{flex:none;gap:8px}
        .dsh-bots .bots-chat-header button{font-size:12px;padding:6px 8px;white-space:nowrap;border-radius:20px}
        .dsh-bots .bots-chat-identity{display:flex;align-items:center;gap:8px;min-width:0}
        .dsh-bots .bots-chat-identity .bots-face{width:32px;height:32px;flex:none;margin:0}
        .dsh-bots .bots-chat-identity h2{font-size:15px;overflow-wrap:anywhere}
        .dsh-bots .bots-chat-workspace .bots-composer{display:flex;align-items:end;gap:8px;border-radius:18px;padding:7px}
        .dsh-bots .bots-chat-workspace .bots-composer label{min-width:0;flex:1;gap:0;font-size:0;margin:0}
        .dsh-bots .bots-chat-workspace .bots-composer textarea{background:transparent;border:0;min-height:45px;resize:none;font-size:13px}
        .dsh-bots .bots-chat-workspace .bots-composer button{border-radius:14px;background:#246659;color:white;flex:none}
        .dsh-bots .bots-inspector{min-width:0;overflow:auto;padding:13px;border-left:1px solid var(--bot-line);background:color-mix(in srgb,currentColor 2%,transparent)}
        .dsh-bots .bots-chat-workspace {
          color-scheme: dark;
          --bot-line: #303030;
          --bot-tint: #242424;
          --bot-accent: #e0af7e;
          color: #f2f2f2;
          background: #121212;
          font-size: 14px;
        }
        .dsh-bots .bots-chat-workspace .bots-list{background:#0e0e0e;padding:12px;gap:4px}
        .dsh-bots .bots-chat-workspace .bots-list button{margin:0;border-radius:12px}
        .dsh-bots .bots-chat-workspace .bots-list button[aria-current=true]{background:#1f1f1f;color:#f5f5f5}
        .dsh-bots .bots-chat-workspace .bots-row-text small{color:#f5f5f5a8;opacity:1;letter-spacing:.015em;-webkit-font-smoothing:antialiased}
        .dsh-bots .bots-chat-workspace .bots-detail{padding:0 18px 16px}
        .dsh-bots .bots-chat-workspace .bots-chat-header{align-items:center;justify-content:center;padding:6px 0 8px;border-bottom:0;background:#121212}
        .dsh-bots .bots-chat-workspace .bots-chat-identity{background:var(--bots-head-surface,#1f1f1f);color:var(--bots-head-ink,#f5f5f5);box-shadow:var(--bots-head-shadow,none);border-radius:999px;min-height:41px;padding:7.5px 13.5px 7.5px 7.5px;border:.5px solid transparent;font-size:14px;font-weight:500;line-height:20px;max-width:100%;-webkit-font-smoothing:antialiased}
        .dsh-bots .bots-chat-workspace .bots-chat-identity:enabled:is(:hover,:focus-visible){background:color-mix(in srgb,currentColor 3.5%,var(--bots-head-surface,#1f1f1f));border-color:transparent}
        .dsh-bots .bots-chat-workspace .bots-chat-identity:focus-visible{outline:2px solid #1e86fc;outline-offset:0}
        .dsh-bots .bots-chat-identity .bots-face{width:24px;height:24px}
        .dsh-bots .bots-chat-identity > span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .dsh-bots .bots-chat-workspace .bots-row-text strong{font-weight:425;letter-spacing:.01em;-webkit-font-smoothing:antialiased}
        .dsh-bots .bots-chat-workspace .bots-contact{position:relative}
        .dsh-bots .bots-chat-workspace .bots-unread-dot{position:absolute;right:8px;top:50%;translate:0 -50%;width:8px;height:8px;border-radius:50%;background:#116dd2}
        .dsh-bots .bots-chat-workspace .bots-contact{gap:10px;min-height:58px;padding-inline:8px;border:0}
        .dsh-bots .bots-chat-workspace .bots-contact:has(.bots-unread-dot){padding-inline-end:20px}
        .dsh-bots .bots-chat-workspace .bots-row-text small{font-size:13px;font-weight:425;line-height:18px}
        .dsh-bots .bots-chat-workspace .bots-composer{position:relative}
        .dsh-bots .bots-chat-workspace .bots-composer .bots-jump-latest{position:absolute;z-index:1;top:-42px;left:50%;translate:-50% 0;display:grid;place-items:center;width:32px;height:32px;padding:0;border-radius:50%;background:#1f1f1f;color:#f5f5f5}
        .dsh-bots .bots-chat-workspace .bots-composer .bots-jump-latest{border-color:transparent;box-shadow:0 1px 3px #1c1c1c1f;transition:background-color 120ms ease-out}
        .dsh-bots .bots-chat-workspace .bots-composer .bots-jump-latest:hover{background:#2c2c2c}
        .dsh-bots .bots-chat-workspace .bots-composer .bots-jump-latest:focus-visible{outline:2px solid #1e86fc;outline-offset:2px}
        .dsh-bots .bots-jump-latest svg{width:16px;height:16px}
        @keyframes dsh-jump-in{from{opacity:0;transform:translateY(6px)}}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-chat-workspace .bots-composer .bots-jump-latest{animation:dsh-jump-in 150ms cubic-bezier(.2,0,0,1) backwards}
        }
        .dsh-bots .bots-chat-workspace .bots-transcript{width:100%;max-width:var(--bots-chat-column-max);align-self:center;box-sizing:border-box;padding-right:0}
        .dsh-bots .bots-chat-workspace .bots-turn{max-width:none;margin:14px auto}
        .dsh-bots .bots-chat-workspace .bots-turn :is(.bots-message-user,.bots-message-reply){white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:20px;letter-spacing:.01em;min-width:36px;max-width:min(560px,80%,calc(100% - 82px));box-sizing:border-box;padding:7px 12px;border-radius:18px}
        .dsh-bots .bots-chat-workspace .bots-turn .bots-message-user{margin-bottom:16px;background:var(--bot-message-fill,#a8672f) linear-gradient(rgb(255 255 255 / .01),transparent);color:#f5f5f5;font-weight:400;-webkit-font-smoothing:antialiased}
        .dsh-bots .bots-message-with-quote{display:grid;width:fit-content;margin:5px 0 0 auto;gap:6px}
        .dsh-bots .bots-message-with-quote blockquote{margin:0;padding-inline-start:8px;border-inline-start:2px solid currentColor;font-size:13px;opacity:.8}
        .dsh-bots .bots-chat-workspace .bots-team-turn .bots-message-user{margin-bottom:15px}
        .dsh-bots .bots-chat-workspace .bots-turn .bots-message-reply{font-weight:425;-webkit-font-smoothing:antialiased;line-height:22px;width:fit-content;margin:0;background:color-mix(in srgb,#f5f5f5 4%,transparent) linear-gradient(rgb(255 255 255 / .03),transparent);color:#f5f5f5}
        .dsh-bots .bots-chat-workspace .bots-composer{width:100%;max-width:var(--bots-chat-column-max);align-self:center;box-sizing:border-box;border-radius:24px;background:#1f1f1f;border-color:var(--bots-composer-edge,#383838);box-shadow:0 2px 8px -1px #0000000d,0 1px 2px #00000008,0 0 0 1px #e4e4e40a}
        .dsh-bots .bots-chat-workspace .bots-turn{position:relative}
        .dsh-bots .bots-chat-workspace .bots-turn .bots-message-user{translate:calc(-1 * var(--bots-time-peek,0px)) 0}
        .dsh-bots .bots-message-time{position:absolute;inset-inline-end:4px;opacity:var(--bots-time-progress,0);transform:translateY(-36px);color:#aaa;font-size:12px;pointer-events:none}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-chat-workspace .bots-transcript:not([data-time-peeking]) .bots-message-user{
            transition:translate 435ms linear(0,.133 8%,.39 16%,.64 24%,.83 32%,.94 40%,1.03 56%,1.02 72%,1)
          }
          .dsh-bots .bots-transcript:not([data-time-peeking]) .bots-message-time{transition:opacity 200ms ease-out}
        }
        .dsh-bots .bots-reply-group{display:flex;flex-direction:column;align-items:flex-start;gap:8px;min-width:0;margin:5px 0}
        .dsh-bots .bots-reply-group{position:relative}
        .dsh-bots .bots-reply-actions{position:absolute;inset:auto 4px 0 auto;opacity:0;pointer-events:none}
        @supports (anchor-scope:--dsh-last-reply){
          .dsh-bots .bots-reply-group{anchor-scope:--dsh-last-reply}
          .dsh-bots .bots-reply-group .bots-message-reply:not(:has(~ .bots-message-reply)){anchor-name:--dsh-last-reply}
          .dsh-bots .bots-reply-actions{position-anchor:--dsh-last-reply;inset:anchor(center) auto auto calc(anchor(right) + 6px);translate:0 -50%}
        }
        .dsh-bots .bots-reply-group:hover .bots-reply-actions,.dsh-bots .bots-reply-actions:focus-within{opacity:1;pointer-events:auto}
        .dsh-bots .bots-reply-actions summary{display:grid;place-items:center;width:28px;height:28px;border-radius:50%;border:1px solid var(--bot-line);background:var(--bot-tint);cursor:pointer;list-style:none}
        .dsh-bots .bots-reply-actions summary::-webkit-details-marker{display:none}
        .dsh-bots .bots-reply-options{position:absolute;z-index:2;right:0;bottom:100%;display:grid;gap:3px;padding:4px;border-radius:10px;background:var(--bot-tint);border:1px solid var(--bot-line)}
        .dsh-bots .bots-reply-options button{display:flex;align-items:center;gap:6px;white-space:nowrap;background:var(--bot-tint);font-size:12px;padding:6px 9px}
        .dsh-bots .bots-reply-copy-status{position:absolute;right:36px;bottom:4px;white-space:nowrap;font-size:12px}
        @media(pointer:coarse){.dsh-bots .bots-reply-actions{opacity:1;pointer-events:auto}}
        .dsh-bots .bots-reply-group .bots-message-time{inset-block-start:8px;transform:none}
        .dsh-bots .bots-reply-group .bots-message-reply:not(:has(~ .bots-message-reply)){border-end-start-radius:6px}
        .dsh-bots .bots-team-reply .bots-reply-group{width:100%;margin-block:2px 0}
        .dsh-bots .bots-team-reply .bots-message-reply:not(:has(~ .bots-message-reply)){border-end-start-radius:18px}
        .dsh-bots .bots-chat-workspace .bots-message-reply p{padding:0;margin:0;max-width:none;width:auto;border-radius:0;background:none}
        .dsh-bots .bots-message-reply > * + *{margin-top:10px}
        .dsh-bots .bots-chat-workspace .bots-message-reply > p:not(:first-child){margin-top:10px}
        .dsh-bots .bots-reply-table{max-width:100%;overflow:auto;white-space:normal}
        .dsh-bots .bots-reply-table table{color:inherit;border-collapse:collapse;font-size:14px;line-height:1.45;text-align:start}
        .dsh-bots .bots-reply-table :is(th,td){padding:8px 12px;text-align:start;vertical-align:top}
        .dsh-bots .bots-reply-table th{font-weight:600}
        .dsh-bots .bots-message-reply :is(ul,ol){margin-block:0;padding-inline-start:20px}
        .dsh-bots .bots-message-reply [data-reply-heading]{font-size:15px;line-height:22px;font-weight:600;margin:0}
        .dsh-bots .bots-message-reply [data-reply-heading="1"]{font-size:22px;line-height:28px;letter-spacing:-.012em}
        .dsh-bots .bots-message-reply [data-reply-heading="2"]{font-size:17px;line-height:24px;letter-spacing:-.008em}
        .dsh-bots .bots-message-reply > [data-reply-heading] + *{margin-top:10px}
        .dsh-bots .bots-message-reply blockquote{position:relative;margin:0;padding:2px 2px 2px 12px}
        .dsh-bots .bots-message-reply blockquote::before{content:'';position:absolute;inset-block:2px;inset-inline-start:2px;width:2px;border-radius:2px;background:color-mix(in srgb,currentColor 22%,transparent)}
        .dsh-bots .bots-message-reply > * + blockquote{margin-block-start:10px}
        .dsh-bots .bots-message-reply li + li{margin-top:4px}
        .dsh-bots .bots-message-reply code{font:inherit;font-family:ui-monospace,Menlo,monospace;font-size:.93em;letter-spacing:normal;padding:0 4px;border-radius:4px;color:#f5f5f5a8;background:#f5f5f50a}
        .dsh-bots .bots-code-plate{min-width:0;border-radius:8px;background:#f5f5f50a;overflow:hidden}
        .dsh-bots .bots-code-tools{display:flex;align-items:center;gap:6px;justify-content:flex-end;padding:3px 8px;color:#f5f5f5a8;font-size:12px}
        .dsh-bots .bots-code-tools span:first-child{margin-right:auto}
        .dsh-bots .bots-code-tools button{display:grid;place-items:center;width:26px;height:26px;padding:0;border-color:transparent;border-radius:6px}
        .dsh-bots .bots-message-reply .bots-code-block{overflow:auto;white-space:pre;margin:0;padding:8px 12px;background:transparent}
        .dsh-bots .bots-message-reply .bots-code-block code{padding:0;background:none}
        .dsh-bots .bots-message-reply li::marker{color:#909090}
        .dsh-bots .bots-time-stamp{display:block;text-align:center;color:#f5f5f5a8;font-size:12px;font-weight:425;line-height:16px;letter-spacing:.01em;margin:22px 0 20px;translate:0 2px;-webkit-font-smoothing:antialiased}
        .dsh-bots .bots-chat-empty{margin:28px auto;text-align:center;color:#aaa}
        .dsh-bots .bots-chat-workspace .bots-composer:focus-within{border-color:#666}
        .dsh-bots .bots-chat-workspace .bots-composer[data-dragging-file]{border-color:var(--bot-send-fill);box-shadow:inset 0 0 0 .5px var(--bot-send-fill)}
        .dsh-bots .bots-chat-workspace .bots-composer textarea{field-sizing:content;min-height:36px;max-height:min(144px,32dvh);overflow-y:auto;line-height:1.4;padding:8px 12px}
        .dsh-bots .bots-chat-workspace .bots-composer textarea:focus-visible{outline:none}
        .dsh-bots .bots-chat-workspace .bots-composer button{display:grid;place-items:center;width:36px;height:36px;padding:0;border-radius:50%;background:var(--bot-message-fill,#a8672f);color:white}
        .dsh-bots .bots-chat-workspace .bots-inspector{background:#181818;padding:16px}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-composer button:active:not(:disabled){transform:scale(.96)}
        }
        .dsh-bots .bots-inspector-top h2{font-size:13px}
        .dsh-bots .bots-inspector-top button{border-radius:50%;padding:3px 8px}
        .dsh-bots .bots-inspector-identity{display:grid;justify-items:center;text-align:center;margin:18px 0 15px}
        .dsh-bots .bots-inspector-identity .bots-face{width:64px;height:64px;margin:0 0 8px;font-size:22px}
        .dsh-bots .bots-inspector-identity p{font-size:12px;opacity:.72;overflow-wrap:anywhere}
        .dsh-bots .bots-device-card,.dsh-bots .bots-inspector details{border:1px solid var(--bot-line);border-radius:10px;margin:9px 0;padding:10px}
        .dsh-bots .bots-device-card{display:grid;gap:3px}
        .dsh-bots .bots-inspector summary{cursor:pointer;font-size:13px}
        .dsh-bots .bots-inspector form{border:0;padding:0;margin:6px 0;font-size:12px}
        @container(max-width:880px){.dsh-bots .bots-chat-workspace,.dsh-bots .bots-chat-workspace.bots-inspecting{grid-template-columns:minmax(144px,25%) minmax(0,1fr)}}

        .dsh-bots{color-scheme:dark;--bot-line:#303030;--bot-tint:#242424;--bot-accent:#e0af7e;background:#121212;color:#f2f2f2;padding-inline:14px;font-family:"Geist Bots",-apple-system,BlinkMacSystemFont,sans-serif}
        .dsh-bots::backdrop{background:#121212}
        .dsh-bots .bots-hero{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:8px;padding:0 0 10px;margin-bottom:8px}
        .dsh-bots .bots-title{gap:6px}
        .dsh-bots .bots-title h1{font-size:16px;margin:0}
        .dsh-bots .bots-hero-actions{grid-column:3;grid-row:1;display:flex;gap:6px}
        .dsh-bots .bots-hero-actions button{font-size:12px;white-space:nowrap;padding:6px 9px;margin:0}
        .dsh-bots .bots-nav{grid-column:2;grid-row:1;justify-content:center;gap:3px;margin:0}
        .dsh-bots .bots-nav button{font-size:12px;padding:6px 8px;border-radius:20px}
        .dsh-bots .bots-composer{transition:box-shadow 160ms ease,border-color 160ms ease}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-inspector-motion{animation:dsh-inspector-enter 260ms cubic-bezier(.2,0,0,1) both}
          .dsh-bots .bots-inspector-slot[aria-hidden=true] .bots-inspector-motion{animation:dsh-inspector-exit 260ms cubic-bezier(.2,0,0,1) both}
        }
        .dsh-bots .bots-inspector-slot{display:contents}
        .dsh-bots .bots-inspector-scrim,.dsh-bots .bots-rail-resize,.dsh-bots .bots-panel-resize{display:none}
        @container(min-width:881px){
          .dsh-bots .bots-rail-resize{display:block;position:absolute;z-index:2;inset:0 auto 0 calc(var(--bots-rail-width) - 3px);width:6px;cursor:col-resize;touch-action:none}
          .dsh-bots .bots-rail-resize:is(:hover,:focus-visible){background:#f5f5f526}
          .dsh-bots .bots-chat-workspace[data-rail-dragging]{transition:none}
          .dsh-bots .bots-chat-workspace[data-rail-compact] .bots-contact .bots-row-text{display:none}
          .dsh-bots .bots-chat-workspace[data-rail-compact] .bots-contact{justify-content:center;min-height:48px;padding:4px}
          .dsh-bots .bots-chat-workspace[data-rail-compact] .bots-rail-tools{flex-direction:column;align-items:center;margin-inline:0;padding-top:30px}
          .dsh-bots .bots-chat-workspace[data-rail-compact] .bots-rail-workspace summary{justify-content:center;font-size:12px;padding-inline:4px}
        }
        .dsh-bots .bots-chat-workspace:not([data-inspector-docked]) .bots-inspector-motion{position:absolute;inset:0 0 0 auto;z-index:2;width:min(var(--bots-panel-preferred,320px),75%);box-shadow:-8px 0 24px #0002}
        .dsh-bots .bots-chat-workspace:not([data-inspector-docked]) .bots-inspector-motion .bots-inspector{height:100%;box-sizing:border-box}
        .dsh-bots .bots-chat-workspace:not([data-inspector-docked]) .bots-inspector-scrim{display:block;position:absolute;inset:0;z-index:1;width:100%;height:100%;margin:0;padding:0;border:0;border-radius:0;background:rgb(0 0 0 / .4);animation:dsh-inspector-fade-in 260ms cubic-bezier(.2,0,0,1) both}
        .dsh-bots .bots-chat-workspace:not([data-inspector-docked]) .bots-inspector-slot[aria-hidden=true] .bots-inspector-scrim{pointer-events:none;animation-name:dsh-inspector-fade-out}
        @media(prefers-reduced-motion:reduce){
          .dsh-bots .bots-chat-workspace:not([data-inspector-docked]) .bots-inspector-scrim,
          .dsh-bots .bots-chat-workspace:not([data-inspector-docked]) .bots-inspector-motion{animation:dsh-inspector-fade-in 120ms ease-out both}
          .dsh-bots .bots-chat-workspace:not([data-inspector-docked]) .bots-inspector-slot[aria-hidden=true] :is(.bots-inspector-motion,.bots-inspector-scrim){animation-name:dsh-inspector-fade-out}
        }
        @container(min-width:881px){
          .dsh-bots .bots-chat-workspace:not([data-inspector-docked]).bots-inspecting{grid-template-columns:var(--bots-rail-width) minmax(0,1fr) minmax(0,0px)}
        }
        .dsh-bots .bots-chat-workspace[data-inspector-docked] .bots-inspector-slot{position:relative;display:block;overflow:hidden;min-width:0}
        .dsh-bots .bots-chat-workspace[data-inspector-docked] .bots-inspector-slot .bots-inspector-motion{width:var(--bots-panel-width);height:100%;animation:none}
        .dsh-bots .bots-chat-workspace[data-inspector-docked] .bots-inspector-motion .bots-inspector{height:100%;box-sizing:border-box}
        .dsh-bots .bots-chat-workspace[data-inspector-docked] .bots-panel-resize{display:block;position:absolute;z-index:3;inset:0 auto 0 0;width:8px;cursor:col-resize;touch-action:none}
        .dsh-bots .bots-chat-workspace[data-inspector-docked] .bots-panel-resize::after{content:'';position:absolute;inset:0 auto 0 0;width:2px;transition:background-color 150ms ease}
        .dsh-bots .bots-chat-workspace[data-inspector-docked] .bots-panel-resize:hover::after{background:#f5f5f526}
        .dsh-bots .bots-chat-workspace[data-inspector-docked] .bots-panel-resize:focus-visible::after{background:var(--bot-accent)}
        .dsh-bots .bots-chat-workspace[data-inspector-docked][data-panel-dragging] .bots-panel-resize::after{background:#f5f5f540}
        .dsh-bots .bots-chat-workspace[data-inspector-docked]:is([data-panel-dragging],[data-rail-dragging]){transition:none}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-chat-workspace[data-inspector-docked]{transition:grid-template-columns 260ms cubic-bezier(.2,0,0,1)}
        }
        @keyframes dsh-inspector-fade-in{from{opacity:0}}
        @keyframes dsh-inspector-fade-out{to{opacity:0}}
        @keyframes dsh-inspector-enter{from{transform:translateX(100%)}}
        @keyframes dsh-inspector-exit{to{transform:translateX(100%)}}
        .dsh-bots .bots-dialog{--dsh-dialog-enter-transform:scale(.96);--dsh-dialog-exit-transform:scale(.98);--dsh-dialog-enter-ms:200ms;--dsh-scrim-enter-ms:160ms;--dsh-dialog-ease:cubic-bezier(.22,1,.36,1)}
        .dsh-bots .bots-dialog[open]{animation:dsh-dialog-enter var(--dsh-dialog-enter-ms) var(--dsh-dialog-ease) both}
        .dsh-bots .bots-dialog[open]::backdrop{animation:dsh-scrim-enter var(--dsh-scrim-enter-ms) var(--dsh-dialog-ease) both}
        .dsh-bots .bots-dialog[open][data-leaving]{animation:dsh-dialog-exit 120ms var(--dsh-dialog-ease) both;pointer-events:none}
        .dsh-bots .bots-dialog[open][data-leaving]::backdrop{animation:dsh-scrim-exit 120ms var(--dsh-dialog-ease) both}
        @media(prefers-reduced-motion:reduce){.dsh-bots .bots-dialog{--dsh-dialog-enter-transform:none;--dsh-dialog-exit-transform:none;--dsh-dialog-enter-ms:120ms;--dsh-scrim-enter-ms:120ms;--dsh-dialog-ease:ease-out}}
        @keyframes dsh-dialog-enter{from{opacity:0;transform:var(--dsh-dialog-enter-transform)}}
        @keyframes dsh-dialog-exit{from{opacity:var(--dsh-dialog-exit-opacity,1);transform:var(--dsh-dialog-exit-start,none)}to{opacity:0;transform:var(--dsh-dialog-exit-transform)}}
        @keyframes dsh-scrim-enter{from{opacity:0}}
        @keyframes dsh-scrim-exit{from{opacity:var(--dsh-scrim-exit-opacity,1)}to{opacity:0}}
        @container(max-width:670px){
          .dsh-bots .bots-hero{grid-template-columns:1fr auto}
          .dsh-bots .bots-hero-actions{grid-column:2}
          .dsh-bots .bots-nav{grid-column:1/-1;grid-row:2;justify-content:flex-start}
          .dsh-bots .bots-chat-workspace{height:max(250px,calc(100dvh - 147px))}
        }
        .dsh-bots .bots-centered-conversation{display:grid;place-items:center;min-width:0;min-height:0;overflow:auto;padding-inline:12px}
        .dsh-bots .bots-inventory-error{display:grid;justify-items:center;gap:12px;padding:16px;text-align:center;font-size:14px}
        .dsh-bots .bots-inventory-error p[role=alert]{margin:0;padding:0;background:none}
        .dsh-bots .bots-inventory-error button{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;font-size:13px}
        .dsh-bots .bots-inventory-error button svg{width:14px;height:14px}
        .dsh-bots .bots-loading-mascot{display:grid;justify-items:center;gap:12px;font-size:13px;color:color-mix(in srgb,currentColor 68%,transparent)}
        @keyframes dsh-loading-reveal{from{opacity:0}to{opacity:1}}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-loading-mascot{animation:dsh-loading-reveal 160ms ease-out 180ms backwards}
        }
        .dsh-bots .bots-loading-status{margin:0;padding:16px;font-size:13px;color:color-mix(in srgb,currentColor 68%,transparent)}
        .dsh-bots .bots-loading-status{display:flex;align-items:center;gap:8px}
        .dsh-bots .bots-loading-status::before{content:'';width:12px;height:12px;box-sizing:border-box;border:1px solid currentColor;border-inline-end-color:transparent;border-radius:50%;flex:none}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-loading-status::before{animation:dsh-host-progress 700ms linear infinite}
        }
        .dsh-bots.bots-full-chat{padding:0}
        .dsh-bots.bots-full-chat > .bots-hero{display:none}
        .dsh-bots.bots-full-chat .bots-chat-workspace{height:100%;border:0;border-radius:0;background:#121212}
        .dsh-bots .bots-chat-workspace .bots-list{padding:12px;gap:4px;border-right:0}
        .dsh-bots .bots-rail-tools{order:-4;display:flex;justify-content:flex-end;gap:8px;margin:0 5px 8px 0}
        .dsh-bots .bots-chat-workspace .bots-list{scrollbar-width:none}
        .dsh-bots .bots-chat-workspace .bots-contact .bots-face{width:40px;height:40px;flex:none;margin:0}
        .dsh-bots .bots-chat-workspace .bots-list .bots-rail-tools button:focus-visible{outline-offset:1px}
        .dsh-bots .bots-chat-workspace .bots-list .bots-rail-tools button{-webkit-app-region:no-drag;display:grid;place-items:center;flex:none;width:40px;height:40px;min-height:0;padding:0;border-radius:50%;border:1px solid #f5f5f514;background:#1f1f1f;color:#f5f5f5eb}
        .dsh-bots .bots-search-pill{order:-3;display:flex;align-items:center;gap:8px;box-sizing:border-box;height:34px;flex:none;padding:0 6px 0 12px;margin-bottom:4px;border:1px solid var(--bot-line);border-radius:999px}
        .dsh-bots .bots-search-pill[hidden]{display:none}
        .dsh-bots .bots-search-pill>svg{width:15px;height:15px;flex:none}
        .dsh-bots .bots-search-pill .bots-search{order:0;flex:1;min-width:0;margin:0;padding:0;border:0;background:transparent;font-size:13px}
        .dsh-bots .bots-search-pill .bots-search:focus-visible{outline:none}
        .dsh-bots .bots-search-pill .bots-search::-webkit-search-cancel-button{display:none}
        .dsh-bots .bots-search-pill:focus-within{border-color:var(--bot-accent)}
        .dsh-bots .bots-chat-workspace .bots-list .bots-search-pill button{display:grid;place-items:center;flex:none;width:24px;height:24px;min-height:0;margin:0;padding:0;border:0;border-radius:50%}
        .dsh-bots .bots-search-pill button svg{width:14px;height:14px}
        .dsh-bots .bots-chat-workspace .bots-list{position:relative;overflow:hidden;max-height:none;border-bottom:0}
        .dsh-bots .bots-rail-frame{position:relative;flex:1;min-height:0}
        .dsh-bots .bots-rail-scroll{display:flex;flex-direction:column;gap:4px;height:100%;overflow:auto;scrollbar-width:none}
        .dsh-bots .bots-rail-fade{position:absolute;inset:0;pointer-events:none}
        .dsh-bots .bots-rail-fade::before,.dsh-bots .bots-rail-fade::after{content:'';position:absolute;inset-inline:0;opacity:0}
        .dsh-bots .bots-rail-fade::before{top:0;height:24px;background:linear-gradient(#0e0e0e,transparent)}
        .dsh-bots .bots-rail-fade::after{bottom:0;height:48px;background:linear-gradient(transparent,#0e0e0e)}
        .dsh-bots .bots-rail-frame[data-fade-top] .bots-rail-fade::before,.dsh-bots .bots-rail-frame[data-fade-bottom] .bots-rail-fade::after{opacity:1}
        @media(prefers-reduced-motion:no-preference){.dsh-bots .bots-rail-fade::before,.dsh-bots .bots-rail-fade::after{transition:opacity 150ms ease-out}}
        .dsh-bots .bots-chat-workspace .bots-rail-scroll .bots-contact{flex-shrink:0}
        .dsh-bots .bots-chat-workspace .bots-list .bots-rail-plugins{display:flex;align-items:center;gap:6px;grid-column:1/-1;min-width:0;width:100%;min-height:36px;margin:0;padding:0 10px;border:1px solid var(--bot-line);border-radius:999px;background:var(--bot-tint);font-size:13px;white-space:nowrap}
        @container(min-width:561px){
          .dsh-bots .bots-chat-workspace:not([data-rail-compact]) .bots-list .bots-rail-plugins{width:calc(100% + 10px);margin-inline-start:-10px;padding-inline:14px;gap:8px}
        }
        .dsh-bots .bots-rail-footer{display:grid;grid-template-columns:36px minmax(0,1fr);align-items:center;gap:8px;flex:none;margin:-4px 1px 6px 10px}
        .dsh-bots .bots-chat-workspace .bots-list .bots-rail-return{display:grid;place-items:center;min-height:0;width:36px;height:36px;margin:0;padding:0;border:1px solid var(--bot-line);border-radius:50%;background:#1f1f1f;color:#aaa}
        .dsh-bots .bots-chat-workspace .bots-contact .bots-row-text{gap:1px}
        .dsh-bots .bots-chat-workspace .bots-contact .bots-row-text strong{font-size:14px;font-weight:500;line-height:20px}
        .dsh-bots .bots-chat-workspace .bots-contact[data-unread] .bots-row-text strong{font-weight:600}
        .dsh-bots .bots-chat-workspace .bots-contact:has(.bots-unread-dot) .bots-row-text small{color:#f5f5f5}
        .dsh-bots .bots-chat-workspace .bots-contact:focus-visible>.bots-unread-dot{opacity:0}
        .dsh-bots .bots-chat-workspace .bots-unread-inline{display:none}
        @media(max-width:767px),(pointer:coarse){
          .dsh-bots .bots-chat-workspace .bots-contact:has(.bots-unread-dot){padding-inline-end:8px}
          .dsh-bots .bots-chat-workspace .bots-contact>.bots-unread-dot{display:none}
          .dsh-bots .bots-chat-workspace .bots-unread-inline{display:inline-block;position:static;translate:none;margin-inline-start:6px;vertical-align:middle;opacity:1}
        }
        @media(prefers-reduced-motion:no-preference){.dsh-bots .bots-unread-dot{animation:dsh-unread-in 130ms cubic-bezier(.22,1,.36,1)}}
        @keyframes dsh-unread-in{from{opacity:0}}
        .dsh-bots .bots-rail-workspace{position:relative;min-width:0}
        @container(min-width:881px){
          .dsh-bots [data-rail-compact] .bots-rail-footer{grid-template-columns:minmax(0,1fr);justify-items:center;gap:4px;margin-inline:0}
          .dsh-bots .bots-chat-workspace[data-rail-compact] .bots-list .bots-rail-plugins{justify-content:center;width:36px;padding:0}
          .dsh-bots [data-rail-compact] .bots-rail-plugins span{display:none}
          .dsh-bots [data-rail-compact] .bots-rail-workspace{width:100%}
        }
        .dsh-bots .bots-rail-workspace summary{box-sizing:border-box;position:relative;display:flex;align-items:center;justify-content:center;cursor:pointer;height:36px;gap:6px;padding:0 12px;border:1px solid #ffffff14;border-radius:999px;background:#1f1f1f;list-style:none;font-size:13px;font-weight:500;line-height:20px;letter-spacing:.01em}
        .dsh-bots .bots-rail-workspace summary>.bots-workspace-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .dsh-bots .bots-rail-workspace summary::-webkit-details-marker{display:none}
        .dsh-bots .bots-rail-workspace summary:hover,.dsh-bots .bots-rail-workspace[open] summary{background:#292929}
        .dsh-bots .bots-rail-workspace-icon{display:grid;place-items:center;color:#aaa}
        .dsh-bots .bots-rail-workspace-icon svg{height:14px;width:14px}
        .dsh-bots [data-rail-compact] .bots-rail-workspace summary{width:40px;height:40px;margin-inline:auto;padding:0}
        .dsh-bots [data-rail-compact] .bots-rail-workspace summary>.bots-workspace-label{display:none}
        .dsh-bots .bots-rail-actions{position:absolute;z-index:2;inset:auto 0 calc(100% + 4px) auto;min-width:94px;width:100%;box-sizing:border-box;padding:4px;background:#1f1f1f;border:1px solid var(--bot-line);border-radius:12px;box-shadow:0 8px 24px #0006}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-rail-workspace[open] .bots-rail-actions{transform-origin:bottom center;animation:dsh-footer-menu-in 150ms cubic-bezier(.22,1,.36,1) both}
        }
        @keyframes dsh-footer-menu-in{from{opacity:0;transform:translateY(4px) scale(.98)}}
        .dsh-bots .bots-chat-workspace .bots-rail-workspace button{min-height:0;padding:6px 12px;white-space:nowrap}
        .dsh-bots .bots-chat-workspace[data-rail-compact] .bots-rail-actions{padding:3px}
        .dsh-bots .bots-chat-workspace[data-rail-compact] .bots-rail-workspace button{justify-content:center;padding:6px 0;font-size:11px;white-space:nowrap}
        .dsh-bots .bots-chat-workspace .bots-detail{padding:4px 16px 16px}
        .dsh-bots .bots-chat-workspace .bots-composer{padding:6px 8px 8px;border-radius:22px}
        .dsh-bots .bots-chat-workspace .bots-composer textarea{display:block;box-sizing:border-box;min-height:28px;padding:4px 12px 4px 0;font-size:14px;font-weight:425}
        .dsh-bots .bots-chat-workspace .bots-composer button{width:28px;height:28px;align-self:end}
        .dsh-bots .bots-chat-workspace .bots-composer button[type=submit]{background:var(--bot-send-fill);color:var(--bot-send-ink);border:0}
        .dsh-bots .bots-chat-workspace .bots-composer :is(button[type=submit],.bots-team-stop):enabled:hover{background:color-mix(in oklab,var(--bot-send-fill),var(--bot-send-ink) 9%)}
        .dsh-bots .bots-chat-workspace .bots-composer .bots-team-stop{background:var(--bot-send-fill);color:var(--bot-send-ink);border:0}
        .dsh-bots .bots-team-stop span{width:10px;height:10px;border-radius:2px;background:currentColor}
        .dsh-bots .bots-chat-workspace .bots-composer button[data-sending=true]{background:#282828;color:#aaa;opacity:1}
        .dsh-bots .bots-chat-workspace .bots-inspector{background:#121212;border-left-color:#1f1f1f}
        .dsh-bots .bots-chat-workspace .bots-composer .bots-voice-button{order:1;background:var(--bot-tint);color:inherit}
        .dsh-bots .bots-chat-workspace .bots-composer:has(.bots-voice-button) :is(button[type=submit],.bots-team-stop){order:2}
        .dsh-bots .bots-voice-feedback{position:absolute;z-index:2;inset:auto 0 calc(100% + 8px);padding:8px 12px;border:1px solid var(--bot-line);border-radius:14px;background:var(--bot-tint);font-size:13px}
        .dsh-bots .bots-voice-feedback[data-phase=recording]{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px}
        .dsh-bots .bots-voice-levels{display:inline-flex;align-items:center;gap:2px;height:20px;flex:none;color:var(--bot-accent)}
        .dsh-bots .bots-voice-levels>span{width:2px;height:calc(2px + var(--level,0) * 16px);border-radius:2px;background:currentColor}
        .dsh-bots .bots-voice-feedback p{max-height:120px;overflow:auto;overflow-wrap:anywhere}
        .dsh-bots .bots-chat-workspace .bots-composer .bots-voice-feedback button{display:inline-flex;width:auto;padding-inline:8px;margin-inline-end:4px;background:transparent;color:inherit}
        .dsh-bots .bots-chat-workspace .bots-composer .bots-voice-feedback .bots-voice-discard{margin-inline-start:auto;margin-inline-end:0;min-height:28px;border-radius:999px;white-space:nowrap}
        .dsh-bots .bots-attach-menu{position:relative;order:-1;align-self:end;flex:none}
        .dsh-bots .bots-attach-menu summary{display:grid;place-items:center;width:28px;height:28px;cursor:pointer;border-radius:50%;background:color-mix(in srgb,var(--bots-control-ink,#f5f5f5) 6%,transparent);color:color-mix(in srgb,var(--bots-control-ink,#f5f5f5) 56%,transparent);box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--bots-control-ink,#f5f5f5) 8%,transparent);list-style:none}
        .dsh-bots .bots-attach-menu summary::-webkit-details-marker{display:none}
        .dsh-bots .bots-attach-menu summary:not([aria-disabled=true]):hover,
        .dsh-bots .bots-attach-menu[open] summary{background:color-mix(in srgb,var(--bots-control-ink,#f5f5f5) 10%,transparent);color:var(--bots-control-ink,#f5f5f5)}
        .dsh-bots .bots-attach-menu summary[aria-disabled=true]{cursor:default;opacity:.55}
        .dsh-bots .bots-attach-options{position:absolute;z-index:2;inset:auto auto calc(100% + 8px) 0;min-width:154px;padding:4px;border:1px solid var(--bot-line);border-radius:12px;background:#1f1f1f;box-shadow:0 8px 24px #0006}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-attach-menu[open] .bots-attach-options{transform-origin:bottom left;animation:dsh-attach-menu-in 120ms cubic-bezier(.22,1,.36,1) both}
        }
        @keyframes dsh-attach-menu-in{from{opacity:0;transform:translateY(-4px) scale(.97)}}
        .dsh-bots .bots-chat-workspace .bots-composer .bots-attach-options button{display:flex;align-items:center;gap:8px;width:100%;height:auto;margin:0;padding:7px 9px;border:0;border-radius:8px;background:transparent;color:inherit;font-size:13px;white-space:nowrap}
        .dsh-bots .bots-chat-workspace .bots-composer .bots-attach-options button:hover{background:var(--bot-tint)}
        .dsh-bots .bots-inspector-top{justify-content:flex-end;gap:8px;margin:-4px -4px 0 0}
        .dsh-bots .bots-chat-workspace .bots-inspector-top button{display:grid;place-items:center;width:36px;height:36px;margin:0;padding:0;border-radius:50%;background:#1f1f1f;border:.5px solid #f5f5f514;color:#f5f5f5eb}
        .dsh-bots .bots-share-status{position:absolute;z-index:1;top:52px;right:16px;margin:0;padding:6px 10px;border-radius:10px;background:#1f1f1f;color:#aaa;font-size:12px}
        .dsh-bots .bots-inspector-identity{position:relative;gap:10px;margin:20px 0 20px}
        .dsh-bots .bots-inspector .bots-inspector-avatar{position:relative;display:grid;place-items:center;padding:0;border:0;background:transparent}
        .dsh-bots .bots-avatar-pencil{position:absolute;inset:0 0 8px;display:grid;place-items:center;opacity:0;pointer-events:none}
        .dsh-bots .bots-inspector-avatar:is(:hover,:focus-visible,[aria-expanded=true]) .bots-face{filter:brightness(.3)}
        .dsh-bots .bots-inspector-avatar:is(:hover,:focus-visible,[aria-expanded=true]) .bots-avatar-pencil{opacity:1}
        @media(prefers-reduced-motion:no-preference){.dsh-bots .bots-inspector-avatar .bots-face{transition:filter 140ms ease}.dsh-bots .bots-avatar-pencil{transition:opacity 140ms ease}}
        .dsh-bots .bots-avatar-editor{position:absolute;z-index:5;top:78px;inset-inline:-5px;box-sizing:border-box;max-height:max(120px,calc(100dvh - 158px));overflow:auto;overscroll-behavior:contain;padding:12px;background:#202020;border:1px solid var(--bot-line);border-radius:16px;box-shadow:0 10px 28px #0008;text-align:left}
        .dsh-bots .bots-avatar-editor .bots-avatar-options{margin:0;padding:6px;border:0;justify-content:center}
        .dsh-bots .bots-avatar-editor .bots-avatar-options legend{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);padding:0}
        .dsh-bots .bots-avatar-editor .bots-avatar-options{display:flex;flex-wrap:wrap;gap:8px;max-width:272px;margin-inline:auto;padding:6px 0}
        .dsh-bots .bots-avatar-editor .bots-avatar-shapes label{display:grid;place-items:center;min-width:0;width:min(48px,calc((100% - 24px)/4));height:48px;padding:0;background:transparent}
        .dsh-bots .bots-avatar-editor [data-avatar-colours]{max-width:232px;margin-top:12px;padding:8px 0}
        .dsh-bots .bots-avatar-editor [data-avatar-colours] label{display:grid;place-items:center;height:32px;padding:0;border-radius:50%;background:transparent}
        .dsh-bots .bots-avatar-editor [data-avatar-colours] label:has(input:checked) .bots-avatar-swatch{box-shadow:0 0 0 3px #202020,0 0 0 4px #f5f5f546}
        .dsh-bots .bots-avatar-error{margin:6px 0 0;color:#ff828a;font-size:12px;line-height:18px}
        .dsh-bots .bots-avatar-editor[data-open=false]{display:none;pointer-events:none}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-avatar-editor{
            /* Reference spring samples every 10ms until each property settles. */
            --bots-avatar-samples:0,.02656,.09225,.18030,.27862,.37879,.47520,.56436,.64435,.71437,.77439,.82488,.86663,.90058,.92774,.94911,.96563,.97814,.98743,.99413,.99881;
            --bots-avatar-travel:linear(var(--bots-avatar-samples),1);
            --bots-avatar-scale:linear(var(--bots-avatar-samples),1.00193,1);
            transform-origin:50% 6px;
            translate:0 0;
            scale:1;
            transition:opacity 150ms cubic-bezier(.22,1,.36,1),translate 210ms var(--bots-avatar-travel),scale 220ms var(--bots-avatar-scale),display 220ms allow-discrete
          }
          .dsh-bots .bots-avatar-editor[data-open=false]{opacity:0;translate:0 -6px;scale:.96;transition-duration:130ms;transition-timing-function:cubic-bezier(.22,1,.36,1)}
          @starting-style{.dsh-bots .bots-avatar-editor[data-open=true]{opacity:0;translate:0 -8px;scale:.94}}
        }
        .dsh-bots .bots-inspector:focus{outline:none}
        .dsh-bots .bots-inspector-identity strong{-webkit-font-smoothing:antialiased;font-size:17px;font-weight:500;line-height:24px;letter-spacing:.01em;translate:0 1px}
        .dsh-bots .bots-inspector-name{max-width:100%;min-width:0;translate:0 1px;-webkit-font-smoothing:antialiased}
        .dsh-bots .bots-inspector-name :is(button,input){display:block;max-width:100%;margin:0;padding:0 10px;border:1px solid transparent;border-radius:8px;background:transparent;font-size:17px;font-weight:500;line-height:22px;letter-spacing:.01em;text-align:center;cursor:text;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
        .dsh-bots .bots-inspector-name input{field-sizing:content;min-width:4ch;outline:none;border-color:var(--bot-accent)}
        .dsh-bots .bots-inspector-name button:hover{background:#ffffff1a;border-color:transparent}
        .dsh-bots .bots-inspector-identity p{margin:2px 0 0}
        .dsh-bots .bots-inspector-nav{display:flex;justify-content:center;gap:2px;margin:8px 0 20px}
        .dsh-bots #dsh-team-inspector .bots-inspector-nav{margin-bottom:28px;translate:0 8px}
        .dsh-bots #dsh-team-inspector .bots-inspector-section{margin-bottom:23px}
        .dsh-bots #dsh-team-inspector:focus{outline:none}
        .dsh-bots .bots-inspector-nav button{height:26px;min-width:0;margin:0;padding:4px 8px;border:0;border-radius:999px;color:#f5f5f5a8;font-size:13px;font-weight:425;line-height:18px;letter-spacing:normal;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;transition:none}
        .dsh-bots .bots-inspector-nav button[aria-selected=true]{color:#f5f5f5}
        .dsh-bots .bots-inspector-nav button:is([aria-selected=true],:hover){background:rgb(245 245 245 / .06)}
        .dsh-bots .bots-inspector-nav button:focus-visible{outline:2px solid #1e86fc;outline-offset:0}
        .dsh-bots .bots-inspector-section{margin:0 0 22px}
        .dsh-bots .bots-inspector-section .bots-inspector-empty-routines{display:grid;place-items:center;min-height:86px;margin:0;padding:0 20px;text-align:center}
        .dsh-bots .bots-inspector-section h3{margin:0 12px 10px;color:#f5f5f5a8;font-size:13px;line-height:18px;font-weight:425}
        .dsh-bots .bots-inspector-section .bots-routine,.dsh-bots .bots-inspector-section .bots-model-row{width:100%;box-sizing:border-box;background:#1f1f1f;border:.5px solid var(--bot-line);border-radius:12px}
        .dsh-bots .bots-inspector .bots-routine{margin:0;padding:0}
        .dsh-bots .bots-routine-header,.dsh-bots .bots-model-row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:12px;text-align:left}
        .dsh-bots .bots-inspector .bots-routine-header{min-height:56px;box-sizing:border-box;padding:8px 12px}
        .dsh-bots .bots-inspector .bots-routine-copy{display:grid;gap:0;text-align:left;flex:1;min-width:0;min-height:0;margin:0;padding:0;border:0;background:none;font-size:13px;font-weight:425;line-height:18px;letter-spacing:.015em}
        .dsh-bots .bots-inspector .bots-routine-switch{position:relative;flex:none;min-height:0;width:32px;height:20px;margin:0;padding:0;border:0;border-radius:999px;background:rgb(245 245 245 / .12)}
        .dsh-bots .bots-routine-switch::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgb(28 28 28 / .12)}
        .dsh-bots .bots-inspector .bots-routine-switch[aria-checked=true]{background:var(--bot-message-fill,#a8672f)}
        .dsh-bots .bots-inspector .bots-routine-switch:enabled[aria-checked=false]:hover{background:rgb(245 245 245 / .16)}
        .dsh-bots .bots-inspector .bots-routine-switch:enabled[aria-checked=true]:hover{background:color-mix(in srgb,var(--bot-message-fill,#a8672f) 90%,#000)}
        .dsh-bots .bots-routine-switch:focus-visible{outline:2px solid #1e86fc;outline-offset:1px}
        .dsh-bots .bots-routine-switch:disabled{cursor:not-allowed}
        @media(pointer:coarse){
          .dsh-bots .bots-routine-switch::before{content:'';position:absolute;inset:-12px -6px}
        }
        .dsh-bots .bots-routine-switch[aria-checked=true]::after{translate:12px 0;transform-origin:right center}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-routine-switch{transition:background-color 200ms ease}
          .dsh-bots .bots-routine-switch::after{transition:translate 240ms cubic-bezier(.16,1,.3,1),scale 160ms cubic-bezier(.16,1,.3,1);transform-origin:left center}
          .dsh-bots .bots-routine-switch[aria-checked=true]::after{transform-origin:right center}
          .dsh-bots .bots-routine-switch:enabled:active::after{scale:1.11 .9}
        }
        @media(prefers-reduced-motion:reduce){
          .dsh-bots .bots-inspector .bots-routine-switch{transition:background-color 200ms ease}
        }
        .dsh-bots .bots-inspector .bots-routine form{margin:0;padding:0 12px 12px;border:0}
        .dsh-bots .bots-inspector .bots-model-row{min-height:40px;padding-block:7px;font-size:13px;font-weight:425;line-height:18px;letter-spacing:.015em}
        .dsh-bots .bots-runtime-select{position:relative;display:flex;align-items:center}
        .dsh-bots .bots-runtime-select select{appearance:none;max-width:180px;height:24px;padding:0 21px 0 25px;border:1px solid #ffffff14;border-radius:8px;background:transparent;color:#f5f5f5;font-size:12px;cursor:pointer}
        .dsh-bots .bots-runtime-select select:disabled{opacity:.55;cursor:default}
        .dsh-bots .bots-runtime-mark{position:absolute;left:6px;width:14px;height:14px;border-radius:50%;background:#ffffff14;pointer-events:none}
        .dsh-bots .bots-runtime-select svg{position:absolute;right:5px;width:12px;height:12px;pointer-events:none}
        .dsh-bots .bots-routine-status,.dsh-bots .bots-model-row span{color:#f5f5f5a8;font-size:13px;line-height:18px;letter-spacing:.015em}
        .dsh-bots .bots-model-value{display:inline-flex;align-items:center;gap:5px}
        .dsh-bots .bots-team-inspector-faces{height:64px;display:flex;align-items:center;justify-content:center}
        .dsh-bots .bots-team-inspector-faces > * + *{margin-inline-start:-16px}
        .dsh-bots .bots-team-inspector-face{position:relative;display:inline-flex;border-radius:24%;background:var(--bots-team-ground,#121212);box-shadow:0 0 0 2px var(--bots-team-ground,#121212)}
        .dsh-bots .bots-team-inspector-faces + strong{translate:0 9px}
        .dsh-bots .bots-team-settings-card{padding:4px;border:.5px solid var(--bot-line);border-radius:12px;background:var(--bots-team-card,#1f1f1f)}
        .dsh-bots .bots-team-inspector-faces .bots-team-inspector-more{position:relative;display:grid;place-items:center;flex:none;min-width:44px;height:44px;margin-inline-start:-6px;border-radius:50%;background:var(--bots-team-card,#222);color:var(--bots-team-muted,#f5f5f5a8);box-shadow:0 0 0 2px var(--bots-team-ground,#121212);font-size:18px;font-weight:500;font-variant-numeric:tabular-nums}
        .dsh-bots .bots-team-setting-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:30px;padding:0 8px;border-radius:8px;font-size:13px}
        .dsh-bots .bots-team-setting-row > :is(bdi,span),.dsh-bots .bots-team-inspector-members button > span:last-child{min-width:0;overflow-wrap:anywhere}
        .dsh-bots .bots-team-setting-row > span{max-width:55%;text-align:end}
        .dsh-bots .bots-team-inspector-members button{max-width:100%}

        .dsh-bots .bots-team-disclosure{display:inline-flex;align-items:center;gap:4px}
        .dsh-bots .bots-team-disclosure svg{width:14px;height:14px;flex:none}
        .dsh-bots .bots-team-setting-row span{color:var(--bots-team-muted,#f5f5f5a8)}
        .dsh-bots .bots-inspector .bots-team-members-link{width:100%;margin:0;padding:0 8px;border:0;background:none;text-align:start}
        .dsh-bots .bots-inspector .bots-team-members-link:hover{background:color-mix(in srgb,currentColor 4%,transparent)}
        .dsh-bots .bots-inspector-top.bots-team-member-header{display:grid;grid-template-columns:36px minmax(0,1fr) 36px;text-align:center;margin-bottom:16px}
        .dsh-bots .bots-chat-workspace .bots-team-member-header .bots-team-page-back{width:28px;height:28px;min-height:0;border:0;border-radius:6px;background:none;color:color-mix(in srgb,currentColor 66%,transparent)}
        .dsh-bots .bots-chat-workspace .bots-team-member-header .bots-team-page-back:hover{background:color-mix(in srgb,currentColor 6%,transparent)}
        .dsh-bots .bots-team-page-back svg{width:14px;height:14px}
        .dsh-bots .bots-team-member-header h2{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;line-height:18px}
        .dsh-bots #dsh-team-inspector{overflow-x:hidden}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-team-page-content{animation:dsh-team-page-in 250ms cubic-bezier(.22,1,.36,1) both}
          .dsh-bots .bots-team-page-content[data-returning]{animation-name:dsh-team-page-return}
        }
        @keyframes dsh-team-page-in{from{opacity:.5;transform:translateX(24px)}}
        @keyframes dsh-team-page-return{from{opacity:.5;transform:translateX(-12px)}}
        .dsh-bots .bots-team-inspector-members > button{width:100%;min-height:36px}
        .dsh-bots .bots-team-setting-description{padding:4px 8px;font-size:12px}
        .dsh-bots .bots-team-setting-description p{margin:2px 0 4px;color:var(--bots-team-muted,#f5f5f5a8);overflow-wrap:anywhere}
        .dsh-bots .bots-team-inspector-members button{display:flex;align-items:center;gap:8px;margin:0;padding:5px 8px;border:0;border-radius:8px;text-align:left;font-size:13px}
        .dsh-bots .bots-inspector-hint{font-size:13px;color:#aaa}
        .dsh-bots .bots-chat-workspace .bots-composer button{transition:background-color 100ms ease,opacity 100ms ease,transform 100ms ease}
        @scope (.client-workspace[data-client-theme="light"] .dsh-bots) {
          :scope,:scope .bots-chat-workspace,:scope.bots-full-chat .bots-chat-workspace,:scope .bots-dialog{
            color-scheme:light;color:#202020;background:#fdfdfd;
            --bot-line:#dedede;--bot-tint:#f1f1f1;--bot-accent:#795338;
          }
          :scope::backdrop{background:#fdfdfd}
          :scope .bots-dialog:not(.bots-team-dialog) .bots-avatar-options{background:#f4f4f4}
          :scope .bots-management-list{background:#f7f7f7}
          :scope .bots-management-list>.bots-offer-row{background:#fff;--bots-offer-wash:4%;box-shadow:0 4px 16px #0000000d,0 1px 3px #0000000a}
          :scope .bots-host-dialog{--bots-host-scrim:#0008}
          :scope .bots-host-icon{background:#e9e9e9;color:#444}
          :scope .bots-host-state,:scope .bots-management :is(small,.bots-management-empty p,.bots-management-empty svg){color:#626262}
          :scope .bots-host-state[data-ready]{color:#216846}
          :scope .bots-attach-menu{--bots-control-ink:#202020}
          :scope .bots-attach-options{background:#fff;color:#202020}
          :scope .bots-chat-workspace .bots-list{background:#f7f7f7}
          :scope .bots-composer{--bots-composer-edge:var(--bot-line)}
          :scope .bots-team-conversation{--bot-send-fill:#202020;--bot-send-ink:#fff;--bot-message-fill:#1c1c1c}
          :scope .bots-team-reply-author{color:color-mix(in srgb,var(--bots-sender-ink,#626262) 58%,#000)}
          :scope .bots-chat-workspace :is(.bots-chat-header,.bots-inspector){background:#fdfdfd}
          :scope .bots-chat-identity{--bots-head-surface:#fff;--bots-head-ink:#202020;--bots-head-shadow:0 4px 12px -1px #1c1c1c14,0 2px 4px -2px #1c1c1c0f}
          :scope .bots-chat-workspace .bots-inspector{border-left-color:var(--bot-line)}
          :scope .bots-chat-workspace .bots-turn .bots-message-reply{background:#f0f0f0;color:#202020}
          :scope .bots-chat-workspace .bots-team-turn .bots-message-reply{background-image:linear-gradient(rgb(255 255 255 / .16),transparent)}
          :scope .bots-chat-workspace .bots-turn .bots-message-user{background-image:linear-gradient(rgb(255 255 255 / .06),transparent)}
          :scope .bots-message-reply code,:scope .bots-code-tools{color:#444}
          :scope .bots-message-reply code,:scope .bots-code-plate{background:#00000009}
          :scope .bots-message-reply .bots-code-block code{background:none}
          :scope .bots-chat-workspace .bots-list button[aria-current=true]{background:#e5e5e5;color:#202020}
          :scope .bots-chat-workspace :is(.bots-row-text small,.bots-time-stamp,.bots-inspector-section h3){color:#626262}
          :scope .bots-chat-workspace .bots-contact:has(.bots-unread-dot) .bots-row-text small{color:#202020}
          :scope .bots-inspector-nav button{color:#626262}
          :scope .bots-inspector-nav button[aria-selected=true]{color:#202020}
          :scope .bots-inspector-nav button:is([aria-selected=true],:hover){background:#e9e9e9}
          :scope .bots-inspector .bots-routine-switch[aria-checked=false]{background:#d1d1d1}
          :scope .bots-inspector .bots-routine-switch:enabled[aria-checked=false]:hover{background:#c6c6c6}
          :scope .bots-runtime-select select{color:#202020;border-color:var(--bot-line)}
          :scope .bots-runtime-mark{background:#ececec}
          :scope :is(#dsh-team-inspector,#dsh-bot-inspector){--bots-team-ground:#fdfdfd;--bots-team-card:#fff;--bots-team-muted:#656565;border-left-color:#ebebeb}
          :scope #dsh-team-inspector .bots-team-settings-card{border-color:#ededed}
          :scope #dsh-team-inspector .bots-inspector-nav button:is([aria-selected=true],:hover){background:#f0f0f0}
          :scope .bots-avatar-editor{background:#fff;color:#202020;border-color:var(--bot-line)}
          :scope .bots-share-status{background:#f1f1f1;color:#424242}
          :scope .bots-inspector-name button:hover{background:#e9e9e9}
          :scope :is(.bots-avatar-editor,.bots-create) [data-avatar-colours] label:has(input:checked) .bots-avatar-swatch{
            box-shadow:0 0 0 3px #fff,0 0 0 4px #707070;
          }
          :scope :is(.bots-team-faces,.bots-working-faces){--bots-face-seam:#f7f7f7}
          :scope .bots-chat-workspace .bots-composer .bots-jump-latest{background:#fff;color:#202020}
          :scope .bots-chat-workspace .bots-composer .bots-jump-latest:hover{background:#f2f2f2}
          :scope .bots-rail-fade::before{background:linear-gradient(#f7f7f7,transparent)}
          :scope .bots-rail-fade::after{background:linear-gradient(transparent,#f7f7f7)}
          :scope .bots-chat-workspace :is(.bots-composer,.bots-rail-actions,.bots-rail-workspace summary),
          :scope .bots-chat-workspace .bots-list .bots-rail-tools button,
          :scope .bots-chat-workspace .bots-inspector-top button,
          :scope .bots-chat-workspace .bots-list :is(.bots-rail-return,.bots-rail-plugins),
          :scope .bots-inspector-section :is(.bots-routine,.bots-model-row){
            background:#fff;border-color:var(--bot-line);color:#202020;
          }
          :scope .bots-create .bots-avatar-options legend,:scope .bots-create footer .bots-create-team-link{color:#626262}
          :scope .bots-create footer .bots-create-team-link:hover:not(:disabled){color:#202020}
          :scope .bots-team-dialog{--bots-picker-muted:#626262;--bots-team-disabled-bg:#dbdbdb;--bots-team-disabled-ink:#686868;--bots-team-primary-hover:#3b3b3b}
          :scope .bots-team-dialog::backdrop{background:#0008}
          :scope .bots-create-name{background:#f4f4f4}
          :scope .bots-identity .bots-create-name input{background:#fff;color:#202020}
          :scope .bots-create :is(input,textarea,select){background:#f7f7f7;color:#202020}
          :scope .bots-team-name input{background:#ebebeb;border-color:transparent}
          :scope .bots-create .bots-primary,:scope .bots-create .bots-primary:hover:not(:disabled){
            background:#202020;border-color:#202020;color:#fff;
          }
        }
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots :is(.bots-rail-tools,.bots-inspector-top) button{transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease,scale 200ms cubic-bezier(.2,1.25,.3,1)}
          .dsh-bots :is(.bots-rail-tools,.bots-inspector-top) button:enabled:active{scale:.96;transition-duration:120ms,120ms,120ms,160ms}
          .dsh-bots .bots-chat-workspace .bots-contact{transition:background-color 150ms cubic-bezier(.22,1,.36,1)}
          .dsh-bots .bots-composer .bots-send-glyph{animation:dsh-send-glyph-in 200ms cubic-bezier(.22,1,.36,1)}
        }
        @keyframes dsh-send-glyph-in{from{opacity:0;transform:scale(.5)}}
        .dsh-bots.bots-team-view{display:flex;flex-direction:column}
        .dsh-bots.bots-team-view>.bots-hero{flex:none}
        .dsh-bots .bots-teams-page{display:flex;flex:1;min-height:0;flex-direction:column}
        .dsh-bots .bots-teams-page>.bots-team-header{flex:none}
        .dsh-bots .bots-teams-page .bots-team-empty{margin:auto;max-width:100%;color:inherit}
        .dsh-bots .bots-teams-page .bots-team-empty :is(p,svg){color:inherit;opacity:.72}
        .dsh-bots .bots-teams-page .bots-team-workspace{--bots-rail-width:clamp(150px,24%,240px);flex:1;height:auto;min-height:0}
        .dsh-bots .bots-team-workspace .bots-contact{min-height:52px;padding:6px 8px}
        .dsh-bots .bots-team-workspace .bots-list{overflow:auto}
        .dsh-bots .bots-team-conversation{min-height:0}
        .dsh-bots .bots-team-conversation .bots-message-user{margin-inline-start:auto}
        .dsh-bots .bots-team-reply{display:grid;grid-template-columns:minmax(0,1fr);justify-items:start}
        .dsh-bots .bots-management{width:min(100%,680px);margin:20px auto;padding:0 12px;box-sizing:border-box}
        .dsh-bots .bots-management h2{margin:0;font-size:18px}
        .dsh-bots .bots-management header{margin-bottom:14px}
        .dsh-bots .bots-management-list{border:1px solid var(--bot-line);border-radius:14px;background:#1a1a1a}
        .dsh-bots .bots-management-row{display:flex;flex-wrap:wrap;align-items:center;gap:12px;padding:12px 14px}
        .dsh-bots .bots-management-row + .bots-management-row{border-top:1px solid var(--bot-line)}
        .dsh-bots .bots-management-label{display:grid;flex:1;gap:3px;min-width:100px;overflow-wrap:anywhere}
        .dsh-bots .bots-management-label p,.dsh-bots .bots-management-empty p{margin:0}
        .dsh-bots .bots-management small,.dsh-bots .bots-management-empty p{color:#aaa;font-size:12px;opacity:1}
        .dsh-bots .bots-management button{margin:0;font-size:12px;white-space:nowrap}
        .dsh-bots .bots-management-actions{display:flex;gap:6px}
        .dsh-bots .bots-host-group + .bots-host-group{margin-top:20px}
        .dsh-bots .bots-host-group h3{margin:0 0 6px;padding-inline:8px;font-size:13px;font-weight:550;opacity:.68}
        .dsh-bots .bots-devices .bots-management-list{margin:0;padding:4px;list-style:none}
        .dsh-bots .bots-device-row{min-height:30px;gap:8px;padding:6px 8px;border-radius:8px}
        .dsh-bots .bots-device-row .bots-management-label strong{font-size:13px;font-weight:500}
        .dsh-bots .bots-host-icon{display:grid;place-items:center;width:24px;height:24px;flex:none;border-radius:6px;background:#272727;color:#ccc}
        .dsh-bots .bots-host-state{display:inline-flex;align-items:center;gap:5px;flex:none;font-size:13px;line-height:18px;color:#aaa}
        .dsh-bots .bots-host-progress{width:11px;height:11px;border:1px solid currentColor;border-inline-end-color:transparent;border-radius:50%}
        @media(prefers-reduced-motion:no-preference){
          .dsh-bots .bots-host-progress{animation:dsh-host-progress 700ms linear infinite}
        }
        @keyframes dsh-host-progress{to{transform:rotate(1turn)}}
        .dsh-bots .bots-host-state[data-ready]{color:#86c8a7}
        .dsh-bots .bots-device-row>button{border-radius:999px}
        .dsh-bots .bots-host-dialog{width:min(560px,calc(100vw - 32px));max-width:calc(100vw - 32px)}
        .dsh-bots .bots-host-dialog::backdrop{background:var(--bots-host-scrim,#000b)}
        .dsh-bots .bots-host-dialog .bots-create-close{top:10px;right:10px;border:0;background:transparent;opacity:.65}
        .dsh-bots .bots-host-dialog .bots-create-close:hover{background:color-mix(in srgb,currentColor 11%,transparent);opacity:1}
        .dsh-bots .bots-host-fields{display:grid;gap:12px;min-height:0;overflow:auto;overscroll-behavior:contain;padding:8px 24px 16px}
        .dsh-bots .bots-host-fields :is(label,p){margin:0}
        .dsh-bots .bots-host-fields p{font-size:13px;color:color-mix(in srgb,currentColor 72%,transparent)}
        .dsh-bots .bots-host-fields input{width:100%;box-sizing:border-box}
        .dsh-bots .bots-management-empty{display:grid;justify-items:center;gap:8px;text-align:center;padding:34px 12px}
        .dsh-bots .bots-offers{width:min(100%,584px)}
        .dsh-bots .bots-offer-heading{display:flex;align-items:center;gap:8px}
        .dsh-bots .bots-offer-heading span{padding:2px 7px;border-radius:999px;background:var(--bot-tint);font-size:12px;font-variant-numeric:tabular-nums}
        .dsh-bots .bots-offer-avatar{display:grid;place-items:center;width:36px;height:36px;flex:none}
        .dsh-bots .bots-offer-search{box-sizing:border-box;display:flex;align-items:center;gap:8px;min-height:32px;margin-bottom:10px;padding:0 10px;border:1px solid transparent;border-radius:8px;background:transparent}
        .dsh-bots .bots-offer-search:focus-within{border-color:var(--bot-accent)}
        .dsh-bots .bots-offer-search input:focus{outline:none}
        .dsh-bots .bots-offer-status{margin:0;padding:32px 16px;text-align:center;font-size:13px;color:color-mix(in srgb,currentColor 68%,transparent)}
        .dsh-bots .bots-offer-search svg{flex:none;width:14px;height:14px;opacity:.65}
        .dsh-bots .bots-offer-search input{flex:1;min-width:0;background:transparent;border:0;color:inherit;font:inherit;font-size:13px}
        .dsh-bots .bots-management-list:has(>.bots-offer-row){display:grid;gap:10px;border:0;background:transparent}
        .dsh-bots .bots-management-list>.bots-offer-row{display:grid;grid-template-columns:36px minmax(0,1fr);padding:14px 16px 16px;border:1px solid var(--bot-line);border-radius:24px;background:#1f1f1f;--bots-offer-wash:2%;align-items:start}
        .dsh-bots .bots-offer-row .bots-management-label{display:block;min-width:0}
        .dsh-bots .bots-offer-details summary{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px;cursor:pointer;list-style:none}
        .dsh-bots .bots-offer-details summary:focus-visible{outline:2px solid var(--bot-accent);outline-offset:3px;border-radius:5px}
        .dsh-bots .bots-offer-details summary::-webkit-details-marker{display:none}
        .dsh-bots .bots-offer-details summary svg{flex:none;width:16px;height:16px;opacity:.62}
        .dsh-bots .bots-offer-details:not([open]) summary svg{transform:rotate(-90deg)}
        .dsh-bots .bots-offer-details:not([open]) > :is(p,small){display:none}
        .dsh-bots .bots-offer-details[open] > :is(p,small){display:block;margin-top:6px}
        .dsh-bots .bots-offer-details[open] > p{margin-top:12px}
        .dsh-bots .bots-offer-row .bots-management-label strong{font-size:15px}
        .dsh-bots .bots-offer-row .bots-management-label p{max-height:160px;overflow:auto;padding:8px 12px;border-radius:12px;background:color-mix(in srgb,currentColor var(--bots-offer-wash),transparent);white-space:pre-wrap;font:inherit;font-size:14px;line-height:20px}
        .dsh-bots .bots-offer-row .bots-offer-read{grid-column:2;justify-self:start;border:0;background:none;padding:4px 2px;text-decoration:underline;text-underline-offset:3px}
        .dsh-bots .bots-offer-history{margin-top:16px;border:1px solid var(--bot-line);border-radius:12px;font-size:13px}
        .dsh-bots .bots-offer-history summary,.dsh-bots .bots-offer-history li>div{display:flex;justify-content:space-between;align-items:center;gap:10px}
        .dsh-bots .bots-offer-history summary{padding:12px;cursor:pointer}
        .dsh-bots .bots-offer-history summary::-webkit-details-marker{display:none}
        .dsh-bots .bots-offer-history ul{list-style:none;margin:0;padding:0 12px}
        .dsh-bots .bots-offer-history li{padding-block:10px;border-top:1px solid var(--bot-line);overflow-wrap:anywhere}
        .dsh-bots .bots-offer-history li span,.dsh-bots .bots-offer-history summary span{flex:none;opacity:.7;font-variant-numeric:tabular-nums}
        .dsh-bots .bots-offer-history li p{margin:6px 0 0;white-space:pre-wrap}
        .dsh-bots .bots-offer-dialog{width:380px;background:#0f0f0f;--bots-offer-action-card:#161616;--bots-offer-action-row:#202020}
        @media(min-width:768px){
          .dsh-bots .bots-offers:has(.bots-offer-dialog[open]){display:grid;grid-template-columns:minmax(0,1fr) 380px;align-items:start;gap:20px;width:100%}
          .dsh-bots .bots-offer-inventory{min-width:0}
          .dsh-bots .bots-dialog.bots-offer-dialog{position:sticky;top:0;inset-inline:auto;width:100%;height:calc(100dvh - 80px);max-height:none;margin:0;border-radius:12px;border-color:var(--bot-line)}
          .dsh-bots .bots-offer-reading{height:100%;align-content:start}
          @media(prefers-reduced-motion:no-preference){
            .dsh-bots .bots-offers:has(.bots-offer-dialog[open]){animation:dsh-offer-reading-dock 260ms cubic-bezier(.2,0,0,1) both}
            .dsh-bots .bots-offers[data-reading-closing]:has(.bots-offer-dialog[open]){animation-name:dsh-offer-reading-undock}
            .dsh-bots .bots-offer-dialog[open]{animation:none}
          }
          @keyframes dsh-offer-reading-dock{
            from{grid-template-columns:minmax(0,1fr) 0px;column-gap:0}
            to{grid-template-columns:minmax(0,1fr) 380px;column-gap:20px}
          }
        }
        @keyframes dsh-offer-reading-undock{
          from{grid-template-columns:minmax(0,1fr) 380px;column-gap:20px}
          to{grid-template-columns:minmax(0,1fr) 0px;column-gap:0}
        }
        .dsh-bots .bots-offer-reading{display:grid;gap:12px;max-height:inherit;overflow:auto;padding:16px;box-sizing:border-box}
        .dsh-bots .bots-offer-reading header{display:flex;align-items:center;justify-content:space-between;gap:12px}
        .dsh-bots .bots-offer-reading-nav{display:flex;align-items:center;justify-content:flex-end;gap:8px;font-size:12px;font-variant-numeric:tabular-nums}
        .dsh-bots .bots-offer-reading-nav button{display:grid;place-items:center;width:28px;height:28px;padding:0;border:0;border-radius:6px}
        .dsh-bots .bots-offer-reading-nav svg{width:14px;height:14px}
        .dsh-bots .bots-offer-reading-label{flex:1;min-width:0;font-size:13px;font-weight:500}
        .dsh-bots .bots-offer-reading-identity{display:flex;align-items:center;gap:10px;min-width:0}
        .dsh-bots .bots-offer-reading-identity h2{margin:0;font-size:15px;line-height:20px;overflow-wrap:anywhere}
        .dsh-bots .bots-offer-reading-close{display:grid;place-items:center;width:32px;height:32px;padding:0;border-radius:50%}
        .dsh-bots .bots-offer-reading p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
        .dsh-bots .bots-offer-reading .bots-offer-purpose{padding-inline-start:34px;font-size:14px;line-height:20px}
        .dsh-bots .bots-offer-reading .bots-management-actions{margin-inline-start:34px}
        .dsh-bots .bots-offer-note{box-sizing:border-box;width:100%;min-height:36px;max-height:120px;field-sizing:content;resize:none;padding:8px 12px;border:1px solid transparent;border-radius:12px;background:transparent;color:inherit;font:inherit}
        .dsh-bots .bots-offer-note:focus-visible{outline:0;border-color:var(--bot-accent)}
        .dsh-bots .bots-offer-reading .bots-management-actions{
          display:grid;gap:6px;padding:8px;border-radius:16px;background:var(--bots-offer-action-card)
        }
        .dsh-bots .bots-offer-reading .bots-management-actions button{
          min-height:40px;padding-inline:14px;text-align:start;border:0;border-radius:12px;
          background:var(--bots-offer-action-row);color:inherit;font-weight:500
        .dsh-bots .bots-offer-reading .bots-management-actions button:enabled:hover{
          background:color-mix(in srgb,currentColor 10%,transparent)
        }
        .dsh-bots .bots-offer-reading .bots-management-actions button:focus-visible{
          outline:2px solid var(--bot-accent);outline-offset:-2px
        }
        @media(max-width:767px){
          .dsh-bots .bots-dialog.bots-offer-dialog{position:fixed;inset:auto 0 0;width:100%;max-width:none;max-height:85dvh;margin:0;border-radius:16px 16px 0 0}
          .dsh-bots .bots-offer-reading{min-height:50dvh;align-content:start}
          .dsh-bots .bots-offer-reading header{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px 8px;margin-bottom:28px}
          .dsh-bots .bots-offer-reading-label{grid-area:1/1;justify-self:start;padding:7px 10px;border-radius:8px;background:var(--bot-tint)}
          .dsh-bots .bots-offer-reading-close{grid-area:1/2}
          .dsh-bots .bots-offer-reading-nav{grid-area:2/1/3/3;justify-self:end}
          .dsh-bots .bots-offer-dialog::backdrop{background:#0008}
          @media(prefers-reduced-motion:no-preference){
            .dsh-bots .bots-offer-dialog{--dsh-dialog-enter-transform:translateY(18px)}
          }
        }
        .dsh-bots .bots-offer-error{grid-column:2;margin:0;font-size:13px;line-height:18px;color:#f89696;overflow-wrap:anywhere}
        @scope (.client-workspace[data-client-theme="light"] .dsh-bots) {
          :scope .bots-offer-dialog{--bots-offer-action-card:#eee;--bots-offer-action-row:#e5e5e5}
          :scope .bots-offer-error{color:#a82c35}
        }
        .dsh-bots .bots-offer-row .bots-management-actions{grid-column:2;justify-self:start;flex-wrap:wrap;justify-content:flex-start}
        .dsh-bots .bots-offer-row .bots-management-actions button{min-height:32px;padding:0 14px;border-radius:999px;font-size:13px}
        .dsh-bots .bots-offer-row .bots-management-actions button:not(.bots-primary){border-color:transparent;background:transparent;color:color-mix(in srgb,currentColor 75%,#888)}
        .dsh-bots .bots-offer-row .bots-management-actions button:not(.bots-primary):enabled:hover{background:color-mix(in srgb,currentColor 8%,transparent)}
        .dsh-bots .bots-management-empty svg{color:#aaa;margin-bottom:4px}
        @container(max-width:767px){
          .dsh-bots .bots-chat-workspace[data-inspector-docked] .bots-inspector-slot{display:contents}
          .dsh-bots .bots-chat-workspace[data-inspector-docked] .bots-panel-resize{display:none}
          .dsh-bots .bots-chat-workspace:not([data-inspector-docked]) .bots-inspector-motion,
          .dsh-bots .bots-chat-workspace[data-inspector-docked] .bots-inspector-slot .bots-inspector-motion{position:absolute;inset:0;z-index:2;width:100%;height:100%;box-shadow:none}
          .dsh-bots .bots-chat-workspace[data-inspector-docked].bots-inspecting{grid-template-columns:var(--bots-rail-width) minmax(0,1fr);transition:none}
          .dsh-bots .bots-chat-workspace .bots-inspector{border-left:0}
          .dsh-bots .bots-chat-workspace #dsh-bot-inspector{background:color-mix(in srgb,currentColor 5%,var(--bots-team-ground,#121212))}
          .dsh-bots #dsh-bot-inspector :is(.bots-device-card,.bots-model-row,.bots-routine){
            min-height:52px;border:0;border-radius:16px;background:var(--bots-team-card,#1f1f1f);font-size:15px;line-height:20px
          }
          .dsh-bots #dsh-bot-inspector :is(.bots-device-card,.bots-model-row,.bots-routine-header){padding-inline:16px}
          .dsh-bots #dsh-bot-inspector .bots-routine-header{min-height:52px}
          .dsh-bots #dsh-bot-inspector .bots-inspector-empty-routines{min-height:50px}
          .dsh-bots .bots-chat-workspace #dsh-team-inspector{background:color-mix(in srgb,currentColor 5%,var(--bots-team-ground,#121212))}
          .dsh-bots #dsh-team-inspector .bots-inspector-section{margin-bottom:22px}
          .dsh-bots :is(#dsh-team-inspector,#dsh-bot-inspector) .bots-inspector-nav button[aria-selected=true]{background:#292929}
          .client-workspace[data-client-theme="light"] .dsh-bots :is(#dsh-team-inspector,#dsh-bot-inspector) .bots-inspector-nav button[aria-selected=true]{background:#e5e5e5}
          .dsh-bots #dsh-team-inspector .bots-team-settings-card{display:grid;gap:2px;padding:0;border:0;border-radius:0;background:none}
          .dsh-bots #dsh-team-inspector .bots-team-settings-card > :is(div,button){
            min-height:52px;padding-inline:16px;border-radius:4px;background:var(--bots-team-card,#1f1f1f);font-size:15px;line-height:20px
          }
          .dsh-bots #dsh-team-inspector .bots-team-settings-card > :first-child{border-start-start-radius:16px;border-start-end-radius:16px}
          .dsh-bots #dsh-team-inspector .bots-team-settings-card > :last-child{border-end-start-radius:16px;border-end-end-radius:16px}
          .dsh-bots #dsh-team-inspector .bots-team-settings-card > button:hover{background:color-mix(in srgb,currentColor 4%,var(--bots-team-card,#1f1f1f))}
        }
        @container(max-width:560px){
          .dsh-bots .bots-device-row{display:grid;grid-template-columns:24px minmax(0,1fr) auto;gap:8px}
          .dsh-bots .bots-device-row .bots-management-label{min-width:0}
          .dsh-bots .bots-device-row>button{grid-column:2/-1;justify-self:end}
          .dsh-bots .bots-device-row .bots-host-state{white-space:nowrap}
          .dsh-bots .bots-offer-row .bots-management-actions{display:grid;width:100%;justify-content:stretch;gap:6px}
          .dsh-bots .bots-offer-row .bots-management-actions button{min-height:40px;border-radius:12px;text-align:start}
          .dsh-bots .bots-offer-row .bots-management-actions button:not(.bots-primary){background:color-mix(in srgb,currentColor 5%,transparent)}
          .dsh-bots .bots-offer-row{gap:8px 12px}
          .dsh-bots .bots-chat-workspace,.dsh-bots .bots-chat-workspace.bots-inspecting{grid-template-columns:clamp(104px,29%,144px) minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
          .dsh-bots .bots-chat-workspace .bots-list{padding:8px 5px}
          .dsh-bots .bots-chat-workspace .bots-detail{padding-inline:10px}
          .dsh-bots .bots-chat-workspace:not([data-inspector-docked]) .bots-inspector-motion{width:100%}
          .dsh-bots .bots-chat-workspace:not([data-inspector-docked]) .bots-inspector{border-left:0}
          .dsh-bots .bots-rail-tools{justify-content:center;margin:0 0 6px}
          .dsh-bots .bots-chat-workspace .bots-contact{gap:5px;min-height:46px;padding-inline:4px}
          .dsh-bots .bots-chat-workspace .bots-contact :is(.bots-face,.bots-team-faces){zoom:.72}
          .dsh-bots .bots-chat-workspace .bots-contact .bots-row-text strong{font-size:12px}
          .dsh-bots .bots-chat-workspace .bots-contact .bots-row-text small{font-size:11px}
          .dsh-bots .bots-rail-footer{margin:0;gap:3px}
          .dsh-bots .bots-rail-workspace summary{padding-inline:4px;font-size:12px}
          .dsh-bots .bots-chat-workspace .bots-turn :is(.bots-message-user,.bots-message-reply){max-width:94%}
          .dsh-bots .bots-chat-workspace .bots-reply-group:has(>.bots-reply-actions)>.bots-message-reply{
            max-width:min(94%,calc(100% - max(38px,var(--bots-time-peek,0px))))
          }
          .dsh-bots .bots-chat-workspace .bots-turn .bots-message-user{
            max-width:min(94%,calc(100% - var(--bots-time-peek,0px)))
          }
        }
        @media(prefers-reduced-motion:reduce){.dsh-bots button,.dsh-bots .bots-composer,.dsh-bots .bots-chat-workspace .bots-composer button{transition:none}}
      `),
      h('header', { className: 'bots-hero' },
        h('div', { className: 'bots-title' }, h('span', { className: 'bots-icon' }, h(BotIcon)), h('h1', null, 'Bots')),
        h('div', { className: 'bots-hero-actions' },
          h('button', { type: 'button', onClick: closeBots }, closeLabel),
          h('button', { className: 'bots-primary',
            type: 'button', disabled: loading || saving || !devices.length, onClick: openCreate, ref: createHeaderButton,
          }, '＋ 新建 Bot')),
        h('nav', { className: 'bots-nav', 'aria-label': 'Bots 工作区' },
        ...[['bots', '我的 Bots'], ['teams', '团队'], ['hosts', '运行设备'], ['offers', '待审提议']].map(([id, title]) =>
          h('button', { key: id, type: 'button', 'aria-pressed': section === id, onClick: () => navigateSection(id),
            ref: button => {
              if (!button || pendingSectionFocus.current !== id || section !== id) return;
              pendingSectionFocus.current = null;
              button.focus({ preventScroll: true });
            },
          }, title)))),
      !editing && error && h('p', { role: 'alert' }, error),
      editing && h('dialog', {
        className: 'bots-dialog bots-bot-create-dialog',
        ref: dialog => {
          createDialog.current = dialog;
          if (dialog && !dialog.open) {
            dialog.showModal();
            dialog.querySelector('input[name=name]')?.focus();
          }
        },
        'aria-label': '新建 Bot',
        onKeyDown: event => { if (event.key === 'Tab') event.currentTarget.setAttribute('data-keyboard-nav', ''); },
        onPointerDown: event => {
          event.currentTarget.removeAttribute('data-keyboard-nav');
          if (event.target === event.currentTarget && !saving) closeCreate();
        },
        onCancel: event => { event.preventDefault(); if (!saving) closeCreate(); },
      }, h('form', { className: 'bots-create', 'aria-label': '新建 Bot', onSubmit: create, onKeyDown: event => {
        if (event.metaKey && event.key === 'Enter' && !event.nativeEvent?.isComposing && event.nativeEvent?.keyCode !== 229) {
          event.preventDefault();
          event.currentTarget.requestSubmit();
        }
      } },
        h('div', { className: 'bots-create-heading' },
          h('h2', null, '新建 Bot'),
          h('button', { className: 'bots-create-close', type: 'button', 'aria-label': '关闭', disabled: saving,
            onClick: closeCreate }, actionIcon('M6 6l12 12M18 6L6 18'))),
        h('div', { className: 'bots-create-body' },
        error && h('p', { role: 'alert' }, error),
        h('div', { className: 'bots-identity', ref: createPortrait },
          h(BotAvatar, { bot: { name: name.trim(), avatar, avatarBody }, animated: true, size: 96, gaze: pointerGaze ?? focusGaze, reaction: createReaction }),
          h('div', { className: 'bots-create-name' }, h('input', { name: 'name', 'aria-label': '名称', placeholder: '名称', value: name,
            onKeyDown: event => {
              if (event.key !== 'Enter' || event.metaKey || event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229) return;
              event.preventDefault();
              if (!saving && engines.length && name.trim() && purpose.trim()) event.currentTarget.form?.requestSubmit();
            },
            onChange: event => {
              const next = event.target.value;
              if (!name.trim() && next.trim()) setCreateReaction({ kind: 'greet' });
              setName(next);
            }, required: true, maxLength: 80 }))),
        avatarShapes({ name: name.trim(), avatar, avatarBody }, body => {
          setAvatarBody(body);
          if (body !== avatarBody) setCreateReaction({ kind: 'hop' });
        }, false, createAvatarWatch),
        avatarOptions({ name: name.trim(), avatar, avatarBody }, colour => {
          setAvatar(colour);
          if (colour !== avatar) setCreateReaction({ kind: 'wiggle' });
        }, false, createAvatarWatch),
        h('textarea', { name: 'purpose', 'aria-label': '职责', placeholder: '它是谁，负责什么？', value: purpose, onChange: event => setPurpose(event.target.value), required: true, maxLength: 1000 }),
        h('div', { className: 'bots-fields' }, h('label', null, '运行设备', h('select', {
          name: 'device', value: creationDevice?.id ?? '',
          onChange: event => {
            if (event.target.value === '__add-host__') openHostDialog(event.currentTarget);
            else setDeviceId(event.target.value);
          },
        }, !creationDevice && h('option', { value: '', disabled: true }, '没有可用设备'), ...devices.map(device => h('option', {
          key: device.id, value: device.id, disabled: device.status !== 'ready' || !device.engines.length,
        }, device.label + (device.status === 'offline' ? ' · 未连接' : device.engines.length ? '' : ' · 无可用 Agent'))),
          h('option', { value: '__add-host__' }, '添加 SSH 主机…'))),
        h('label', null, 'Agent', h('select', { name: 'engine' }, ...engines.map(engine => h('option', { key: engine }, engine))))),
        ),
        h('footer', null,
          h('button', { className: 'bots-create-team-link', type: 'button', disabled: saving, onClick: () => closeCreate(() => {
            navigateSection('teams');
            setCreatingTeam(true);
          }) }, '新建团队'),
          h('select', { className: 'bots-template-select', 'aria-label': '模板', disabled: saving,
            value: template, onChange: event => {
              const choice = event.target.value;
              setTemplate(choice);
              if (choice) {
                setName(choice);
                setPurpose(templates[choice]);
              }
            },
          }, h('option', { value: '' }, '模板'), ...Object.keys(templates).map(label => h('option', { key: label }, label))),
          h('button', { type: 'button', disabled: saving, onClick: closeCreate }, '取消'),
          h('button', { className: 'bots-primary', type: 'submit', 'aria-keyshortcuts': 'Meta+Enter', 'aria-busy': saving, disabled: saving || !engines.length || !name.trim() || !purpose.trim() },
            saving ? '正在创建…' : '创建', !saving && h('kbd', { 'aria-hidden': true }, '⌘↵'))))),
      addingHost && h('dialog', {
          className: 'bots-dialog bots-host-dialog', 'aria-label': '添加 SSH 主机', 'aria-describedby': 'dsh-host-description',
          ref: dialog => {
            hostDialog.current = dialog;
            if (!dialog || dialog.open) return;
            dialog.showModal();
            dialog.querySelector('input[name=label]')?.focus();
          },
          onCancel: event => { event.preventDefault(); if (!saving) closeHostDialog(); },
          onClick: event => {
            if (event.target === event.currentTarget && !saving) closeHostDialog();
          },
        }, h('form', { className: 'bots-create', onSubmit: addHost, 'aria-busy': saving },
          h('div', { className: 'bots-create-heading' },
            h('h2', null, '添加 SSH 主机'),
            h('button', { className: 'bots-create-close', type: 'button', 'aria-label': '关闭', disabled: saving,
              onClick: closeHostDialog }, CloseGlyph())),
          h('div', { className: 'bots-host-fields' },
            h('p', { id: 'dsh-host-description' }, '使用本机 SSH 配置中已有的别名登记运行设备。'),
            h('label', null, '显示名称', h('input', { name: 'label', required: true, maxLength: 80, value: hostLabel, onChange: event => setHostLabel(event.target.value) })),
            h('label', null, 'SSH 别名', h('input', { name: 'alias', required: true, maxLength: 80, spellCheck: false, autoCapitalize: 'none', value: hostAlias,
              'aria-invalid': hostError?.field === 'alias' || undefined,
              'aria-describedby': hostError?.field === 'alias' ? 'dsh-host-error' : undefined,
              onChange: event => {
                setHostAlias(event.target.value);
                if (hostError?.field === 'alias') setHostError(null);
              } })),
            hostError && h('p', { id: 'dsh-host-error', role: 'alert' }, hostError.message)),
          h('footer', null,
            h('button', { type: 'button', disabled: saving, onClick: () => closeHostDialog() }, '取消'),
            h('button', { className: 'bots-primary', type: 'submit', disabled: saving || !hostLabel.trim() || !hostAlias.trim() }, saving ? '正在登记…' : '登记主机')))),
      section === 'hosts' && h('section', { className: 'bots-management bots-devices', 'aria-label': '运行设备' },
        h('header', null, h('h2', null, '运行设备'),
          h('button', { type: 'button', disabled: loadingDevices, onClick: event => openHostDialog(event.currentTarget) }, '添加主机')),
        loadingDevices && h('p', { className: 'bots-loading-status', role: 'status' }, '正在读取运行设备…'),
        !loadingDevices && deviceError && h('div', { className: 'bots-management-empty' },
          h('p', { role: 'alert' }, '无法读取运行设备。'),
          h('button', { type: 'button', onClick: () => void retryDevices() }, '重试')),
        deviceWarning && h('p', { role: 'status' }, deviceWarning),
        deviceGroup('本机', devices.filter(device => device.id === 'local')),
        deviceGroup('远程主机', devices.filter(device => device.id !== 'local')),
        probeNotice && h('p', { role: 'status' }, probeNotice)),
      section === 'offers' && h(Offers, { devices, onAccepted: async () => {
        const response = await readInventory('/api/bots?view=profiles');
        if (!response.ok) throw new Error();
        setProfiles((await response.json()).bots);
      } }),
      section === 'teams' && h(Teams, {
        profiles, editing: creatingTeam, setEditing: setCreatingTeam, openVoiceSettings,
        onCreated: team => {
          composerAutofocus.current = 'team:' + team.id;
          openTeam(team);
          setInspecting(false);
          navigateSection('bots');
        },
        onOpenDetails: team => {
          openTeam(team);
          navigateSection('bots');
          setInspecting(true);
        },
      }),
      section === 'bots' && h('div', {
        tabIndex: -1,
        'aria-label': 'Bot 对话工作区',
        className: 'bots-workspace bots-chat-workspace' + (inspecting && (activeTeam || activeBot) ? ' bots-inspecting' : ''),
        style: { '--bots-rail-width': visibleRailWidth + 'px', '--bots-panel-width': visiblePanelWidth + 'px', '--bots-panel-preferred': panelWidth + 'px' },
        'data-rail-compact': visibleRailWidth === 80 ? '' : undefined,
        'data-inspector-docked': inspectorDocked ? '' : undefined,
      },
        h('nav', { className: 'bots-list', 'aria-label': 'Bot 列表' },
          h('div', { className: 'bots-rail-frame' },
            h('div', { className: 'bots-rail-scroll', ref: railScroller, onKeyDown: event => walkRailRows(event, searching ? searchInput.current : null), onScroll: event => updateScrollFade(event.currentTarget) },
          ...visibleBots.map(bot => {
            const working = Boolean(sendingCounts[bot.id]);
            const unread = unreadBots.has(bot.id) && viewedBotId !== bot.id;
            return h('button', {
              className: 'bots-contact', key: bot.id,
              type: 'button', 'aria-label': working ? bot.name + ' · 正在回复' : unread ? bot.name + ' · 有未读回复' : bot.name, title: bot.name, onClick: () => selectBot(bot.id, true),
              'aria-current': !activeTeam && activeBot?.id === bot.id ? 'true' : undefined,
              'data-unread': unread ? '' : undefined,
              onPointerEnter: event => { if (event.pointerType === 'mouse') setHoveredBot(bot.id); },
              onPointerLeave: () => setHoveredBot(current => current === bot.id ? null : current),
            }, botFace(bot, false, 32, false, hoveredBot === bot.id, working),
            h('span', { className: 'bots-row-text' }, h('strong', { dir: 'auto' }, bot.name,
                unread && !working && h('span', { className: 'bots-unread-dot bots-unread-inline', 'aria-hidden': true })),
              h('small', { dir: 'auto' }, working ? '正在回复…' : plainPreviewText(bot.preview || '') || bot.purpose)),
            unread && !working && h('span', { className: 'bots-unread-dot', 'aria-hidden': true }));
          }),
          h(RailTeams, { profiles, query, hasBotMatches: visibleBots.length > 0, activeTeam, unreadTeams, sendingCounts, revision: teamRevision, onOpen: openTeam,
            onRowsChanged: () => { if (railScroller.current) updateScrollFade(railScroller.current); } }),),
            h('div', { className: 'bots-rail-fade', 'aria-hidden': true })),
          h('div', { className: 'bots-search-pill', id: searchId, hidden: !searching },
            actionIcon('M10.5 18a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15m5.3-2.2L21 21'),
            h('input', { className: 'bots-search', type: 'search', 'aria-label': '搜索 Bot', placeholder: '搜索 Bot', value: query, hidden: !searching,
              ref: searchInput, onChange: event => setQuery(event.target.value),
              onKeyDown: event => {
                if (event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229 ||
                    !['ArrowDown', 'Enter'].includes(event.key)) return;
                const matches = railScroller.current?.querySelectorAll('button.bots-contact');
                if (!matches?.length) return;
                const canConfirm = event.key === 'Enter' && query.trim() && matches.length === 1;
                if (event.key === 'Enter' && !canConfirm) return;
                event.preventDefault();
                if (canConfirm) matches[0].click();
                else matches[0].focus();
              } }),
            h('button', { type: 'button', 'aria-label': '关闭搜索', title: '关闭搜索', onClick: closeSearch }, CloseGlyph())),
          h('div', { className: 'bots-rail-tools' },
            h('button', { type: 'button', 'aria-label': '搜索 Bot', 'aria-expanded': searching, 'aria-controls': searchId, ref: searchButton, onClick: () => {
              if (searching) closeSearch();
              else setSearching(true);
            } }, h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true },
              h('path', { fill: 'currentColor', fillRule: 'evenodd', d: 'M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0m-.82 4.74a6 6 0 1 1 1.06-1.06l2.79 2.79a.75.75 0 1 1-1.06 1.06z' }))),
            (loading || profiles.length > 0) && h('button', { type: 'button', 'aria-label': '新建 Bot', title: '新建 Bot', onClick: openCreate, ref: createRailButton, disabled: !devices.length || saving }, PlusGlyph())),
          h('div', { className: 'bots-rail-footer' },
            pluginNavigation?.openList && h('button', {
              className: 'bots-rail-plugins', type: 'button', 'aria-label': '插件管理', title: '打开 Harness 插件与连接器设置',
              onClick: () => openPlugins(),
            }, actionIcon('M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0zm6 9v4'), h('span', null, '插件管理')),
            h('button', { className: 'bots-rail-return', type: 'button', 'aria-label': closeLabel, title: closeLabel, onClick: closeBots },
              actionIcon('M10 5l-7 7 7 7M3 12h18')),
            h('details', {
              className: 'bots-rail-workspace',
              onKeyDown: event => {
                if (event.key !== 'Escape' || !event.currentTarget.open) return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.open = false;
                event.currentTarget.querySelector('summary')?.focus();
              },
              onBlur: event => {
                if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
              },
            },
              h('summary', { 'aria-label': '工作台', title: '工作台' },
                !workspaceIconOnly && h('span', { className: 'bots-workspace-label' }, '工作台'), h('span', { className: 'bots-rail-workspace-icon' },
                  actionIcon('M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z'))),
              h('div', { className: 'bots-rail-actions' },
                ...[['teams', '团队'], ['hosts', '运行设备'], ['offers', '待审提议']].map(([id, title]) =>
                  h('button', { key: id, type: 'button', 'aria-label': title, onClick: () => {
                    pendingSectionFocus.current = id;
                    navigateSection(id);
                  } }, title)))))),

        inventoryError ? h(ConversationError, { message: inventoryError, onRetry: () => {
          setInventoryError('');
          setDeviceError(false);
          setLoading(true);
          setLoadingDevices(true);
          setInventoryAttempt(attempt => attempt + 1);
        } }) :
        loading ? h(ConversationLoading, { label: '正在读取 Bots…' }) : activeTeam ? h(TeamConversation, {
          key: activeTeam.id, team: activeTeam, profiles, inspecting, inspectorToggle, openVoiceSettings, autofocus: composerAutofocus,
          toggleInspector: () => {
            if (inspecting) closeInspector();
            else { setInspectorPage('details'); setInspecting(true); }
          },
          onSending: (id, change) => trackSending('team:' + id, change),
          onUpdated: replied => {
            setTeamRevision(value => value + 1);
            if (replied && viewedTeam.current !== activeTeam.id) setUnreadTeams(current => new Set([...current, activeTeam.id]));
          },
        }) : activeBot ? renderBot(activeBot) :
          h('div', { className: 'bots-conversation bots-centered-conversation' }, h('section', { className: 'bots-empty' },
            h('span', { className: 'bots-icon' }, h(BotIcon)),
            h('h2', null, '创建你的第一个 Bot'),
            h('p', null, '从模板开始，选择运行设备和 Agent。'),
            h('button', { className: 'bots-primary', type: 'button', onClick: openCreate, ref: createRailButton, disabled: !devices.length || saving }, '新建 Bot'))),
        inspectorMounted && (activeTeam || activeBot) && h('div', {
          className: 'bots-inspector-slot',
          'aria-hidden': inspecting ? undefined : true,
          ref: element => { if (element) element.inert = !inspecting; },
          onKeyDown: event => {
            if (!inspecting || event.key !== 'Tab' || event.defaultPrevented) return;
            const width = event.currentTarget.closest('.bots-chat-workspace')?.clientWidth;
            if (inspectorDocked && !(width < 768)) return;
            const controls = [...event.currentTarget.querySelectorAll('.bots-inspector :is(button,input,select,textarea,a[href],summary,[tabindex])')]
              .filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && control.getClientRects().length);
            const first = controls[0];
            const last = controls.at(-1);
            const boundary = event.shiftKey ? first : last;
            if (!first || (event.target !== boundary && controls.includes(event.target))) return;
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          },
        }, h('button', { className: 'bots-inspector-scrim', type: 'button', tabIndex: -1, 'aria-label': '关闭详情遮罩', onClick: closeInspector }),
        h('div', { className: 'bots-inspector-motion' },
          activeTeam ? renderTeamInspector(activeTeam) : renderInspector(activeBot)),
        h('div', { className: 'bots-panel-resize', role: 'separator', tabIndex: 0,
          'aria-label': '调整详情栏宽度', 'aria-orientation': 'vertical',
          'aria-valuemin': 280, 'aria-valuemax': panelMax, 'aria-valuenow': visiblePanelWidth,
          onDoubleClick: () => resizePanel(320, true),
          onKeyDown: event => {
            const widths = { ArrowLeft: visiblePanelWidth + 16, ArrowRight: visiblePanelWidth - 16, Home: 280, End: panelMax };
            if (!Object.hasOwn(widths, event.key)) return;
            event.preventDefault();
            if (event.key === 'ArrowLeft' && visiblePanelWidth >= panelMax) return;
            resizePanel(widths[event.key], true);
          },
          onPointerDown: event => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            event.currentTarget.closest('.bots-chat-workspace').dataset.panelDragging = '';
            panelDrag.current = { x: event.clientX, width: visiblePanelWidth, latest: null };
          },
          onPointerMove: event => {
            const drag = panelDrag.current;
            if (drag && (drag.latest !== null || event.clientX !== drag.x)) {
              drag.latest = resizePanel(drag.width + drag.x - event.clientX);
            }
          },
          onLostPointerCapture: event => {
            const latest = panelDrag.current?.latest;
            if (latest != null) resizePanel(latest, true);
            panelDrag.current = null;
            delete event.currentTarget.closest('.bots-chat-workspace').dataset.panelDragging;
          },
        })),
        h('div', { className: 'bots-rail-resize', role: 'separator', tabIndex: 0,
          'aria-label': '调整 Bot 列表宽度', 'aria-orientation': 'vertical',
          'aria-valuemin': 80, 'aria-valuemax': 400, 'aria-valuenow': visibleRailWidth,
          onKeyDown: event => {
            const widths = { ArrowLeft: visibleRailWidth <= 240 ? 80 : visibleRailWidth - 16, ArrowRight: visibleRailWidth === 80 ? expandedRail.current : visibleRailWidth + 16, Home: 80, End: 400 };
            if (!Object.hasOwn(widths, event.key)) return;
            event.preventDefault();
            resizeRail(widths[event.key], true);
          },
          onPointerDown: event => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            event.currentTarget.parentElement.dataset.railDragging = '';
            railDrag.current = { x: event.clientX, width: visibleRailWidth, latest: visibleRailWidth };
          },
          onPointerMove: event => {
            const drag = railDrag.current;
            if (drag) drag.latest = resizeRail(drag.width + event.clientX - drag.x);
          },
          onLostPointerCapture: event => {
            if (railDrag.current) saveRailWidth(railDrag.current.latest);
            railDrag.current = null;
            delete event.currentTarget.parentElement.dataset.railDragging;
          },
        })));
    function botFace(bot, animated = false, size = 36, hoverMotion = false, hoverPreview = false, working = false) {
      return h('span', { className: 'bots-icon bots-face' }, h(BotAvatar, { bot, animated, size, hoverMotion, hoverPreview, working }));
    }

    function renderBot(bot) {
      const deviceLabel = devices.find(device => device.id === bot.device)?.label ?? bot.device;
      return h('section', { className: 'bots-detail', key: bot.id },
        h('header', { className: 'bots-chat-header' },
          h('button', { className: 'bots-chat-identity', type: 'button', 'aria-label': bot.name + ' · Bot 设置',
            title: `${deviceLabel} · ${bot.engine}`, 'aria-expanded': inspecting,
            'aria-controls': inspecting ? 'dsh-bot-inspector' : undefined, ref: inspectorToggle,
            onClick: () => {
              if (inspecting) {
                closeInspector();
                return;
              }
              setInspectorPage('details');
              setInspecting(true);
            } }, botFace(bot, false, 24), h('span', { dir: 'auto' }, bot.name))),
        h(Conversation, { key: bot.id, bot, autofocus: composerAutofocus, onSending: trackSending, openVoiceSettings, onCompleted: (id, preview) => {
          setProfiles(current => current.map(entry => entry.id === id ? { ...entry, preview } : entry));
          if (viewedBot.current !== id) setUnreadBots(current => new Set([...current, id]));
        } }));
    }

    async function copyConversation(bot) {
      setShareStatus({ id: bot.id, text: '正在复制…' });
      try {
        const response = await request('/api/bots/' + bot.id + '/turns');
        if (!response.ok) throw new Error();
        const { turns } = await response.json();
        const transcript = turns.filter(turn => turn.status === 'completed')
          .map(turn => ['你', turn.prompt, bot.name, turn.reply ?? ''].join('\n')).join('\n\n');
        if (!transcript) {
          setShareStatus({ id: bot.id, text: '没有可复制的会话。' });
          return;
        }
        await navigator.clipboard.writeText(transcript);
        setShareStatus({ id: bot.id, text: '已复制会话。' });
      } catch {
        setShareStatus({ id: bot.id, text: '无法复制会话。' });
      }
    }

    function openTeam(team) {
      setInspectorPage('details');
      setAvatarEditor(null);
      setActiveTeam(team);
      settings.controller.set({ lastConversationId: null });
      setUnreadTeams(current => current.has(team.id) ? new Set([...current].filter(id => id !== team.id)) : current);
    }

    function selectBot(id, keepInspector = false) {
      if (activeTeam && !keepInspector) setInspecting(false);
      if (activeTeam && keepInspector) setInspectorPage('details');
      setAvatarEditor(null);
      setActiveTeam(null);
      setSelected(id);
      const bot = profiles.find(entry => entry.id === id);
      if (bot?.conversationId) settings.controller.set({ lastConversationId: bot.conversationId });
    }

    function renderTeamInspector(team) {
      const members = team.botIds.map(id => profiles.find(bot => bot.id === id)).filter(Boolean);
      const pageTitles = { members: '成员', instructions: '成员指令', runtimes: '运行时', hosts: '运行设备' };
      const pageTitle = pageTitles[inspectorPage];
      if (pageTitle) {
        const back = () => {
          restoreTeamPageFocus.current = inspectorPage;
          setInspectorPage('details');
        };
        return h('aside', { className: 'bots-inspector', id: 'dsh-team-inspector', 'aria-label': '团队' + pageTitle, key: team.id, tabIndex: -1, ref: inspectorFocus,
          onKeyDown: event => {
            if (event.key !== 'Escape' || event.defaultPrevented || (event.nativeEvent ?? event).isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            back();
          },
        },
          h('header', { className: 'bots-inspector-top bots-team-member-header' },
            h('button', { type: 'button', 'aria-label': '返回团队详情', className: 'bots-team-page-back', title: '详情', ref: teamPageBack,
              onClick: back }, actionIcon('M15 6l-6 6 6 6')),
            h('h2', null, pageTitle),
            h('button', { type: 'button', 'aria-label': '关闭团队详情', onClick: closeInspector }, CloseGlyph())),
          h('section', { className: 'bots-team-settings-card bots-team-inspector-members bots-team-page-content', 'aria-label': pageTitle + '列表' },
            ...members.map(bot => {
              if (inspectorPage === 'instructions') return h('div', { key: bot.id, className: 'bots-team-setting-description', dir: 'auto' },
                h('strong', null, bot.name), h('p', null, bot.purpose || '未设置指令'));
              if (inspectorPage === 'hosts') return h('div', { key: bot.id, className: 'bots-team-setting-row' },
                h('bdi', null, bot.name), h('span', null, devices.find(device => device.id === bot.device)?.label ?? bot.device));
              if (inspectorPage === 'runtimes') return h('div', { key: bot.id, className: 'bots-team-setting-row' },
                h('bdi', null, bot.name), h('span', null, bot.engine));
              return h('button', { key: bot.id, type: 'button', onClick: () => selectBot(bot.id) },
                h(BotAvatar, { bot, size: 24 }), h('span', { dir: 'auto' }, bot.name));
            })));
      }
      const pageLink = (page, value) => h('button', {
        className: 'bots-team-setting-row bots-team-members-link', type: 'button', 'data-team-page': page,
        ref: button => {
          if (!button || restoreTeamPageFocus.current !== page) return;
          restoreTeamPageFocus.current = null;
          button.focus({ preventScroll: true });
        },
        onClick: () => setInspectorPage(page),
      }, pageTitles[page], h('span', { className: 'bots-team-disclosure' }, value, actionIcon('M9 6l6 6-6 6')));
      return h('aside', { className: 'bots-inspector', id: 'dsh-team-inspector', 'aria-label': '团队详情', key: team.id, tabIndex: -1, ref: inspectorFocus },
        h('header', { className: 'bots-inspector-top' },
          h('button', { type: 'button', 'aria-label': '关闭团队详情', onClick: closeInspector },
            CloseGlyph())),
        h('div', { className: 'bots-inspector-identity' },
          h('div', { className: 'bots-team-inspector-faces', 'aria-hidden': true },
            ...members.slice(0, 3).map(bot => h('span', { key: bot.id, className: 'bots-team-inspector-face' },
              h(BotAvatar, { bot, size: members.length > 1 ? 52 : 64, expression: "happy" }))),
            members.length > 3 && h('span', { className: 'bots-team-inspector-more' }, '+' + (members.length - 3))),
          h('strong', { dir: 'auto' }, team.name)),
        h(InspectorTabs, { prefix: 'dsh-team', advancedLabel: '高级', label: '团队详情页签', value: inspectorPage, onChange: setInspectorPage }),
        h('div', { role: 'tabpanel', id: 'dsh-team-panel-details', className: restoreTeamPageFocus.current ? 'bots-team-page-content' : undefined, 'data-returning': restoreTeamPageFocus.current ? '' : undefined, 'aria-labelledby': 'dsh-team-tab-details', hidden: inspectorPage !== 'details' },
        h('section', { className: 'bots-inspector-section', 'aria-label': '详情' },
          h('div', { className: 'bots-team-settings-card' },
            h('div', { className: 'bots-team-setting-row' }, '谁回复', h('span', null, '全体成员')),
            pageLink('hosts', '按成员'),
            pageLink('instructions', members.some(bot => bot.purpose?.trim()) ? undefined : '无'),
            pageLink('members', members.length))),
        h('section', { className: 'bots-inspector-section', 'aria-label': '运行时' },
          h('div', { className: 'bots-team-settings-card' }, pageLink('runtimes', '按成员')))),
        h('div', { role: 'tabpanel', id: 'dsh-team-panel-device', 'aria-labelledby': 'dsh-team-tab-device', hidden: inspectorPage !== 'device' },
          h('section', { className: 'bots-team-settings-card', 'aria-label': '成员设备' },
            ...members.map(bot => {
              const device = devices.find(item => item.id === bot.device);
              return h('div', { key: bot.id, className: 'bots-team-setting-row' },
                h('bdi', null, bot.name), h('span', null, device?.label ?? bot.device, ' · ', device?.status === 'ready' ? '可用' : '离线'));
            }))),
        h('div', { role: 'tabpanel', id: 'dsh-team-panel-advanced', 'aria-labelledby': 'dsh-team-tab-advanced', hidden: inspectorPage !== 'advanced' },
          h('section', { className: 'bots-team-settings-card bots-team-inspector-members', 'aria-label': '成员运行时' },
            ...members.map(bot => h('button', { key: bot.id, type: 'button', onClick: () => {
              selectBot(bot.id);
              setInspectorPage('advanced');
              setInspecting(true);
            } }, h(BotAvatar, { bot, size: 24 }), h('span', null, bot.name, ' · ', bot.engine))))));

    }

    function renderInspector(bot) {
      const device = devices.find(entry => entry.id === bot.device);
      return h('aside', {
        className: 'bots-inspector', id: 'dsh-bot-inspector', tabIndex: -1, ref: inspectorFocus, 'aria-label': 'Bot 详情', key: 'inspector-' + bot.id,
        style: { '--bot-message-fill': botAppearance(bot).fill },
        onKeyDown: event => {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          closeInspector();
        },
      },
        h('header', { className: 'bots-inspector-top' },
          h('button', { type: 'button', 'aria-label': '复制会话', title: '复制会话', onClick: () => void copyConversation(bot) },
            filledIcon('M7.47 1.22a.75.75 0 0 1 1.06 0l2.5 2.5a.75.75 0 1 1-1.06 1.06L8.75 3.56v7.69a.75.75 0 0 1-1.5 0V3.56L6.03 4.78a.75.75 0 0 1-1.06-1.06zM4.25 6.5a.75.75 0 0 1 0 1.5H4a1.5 1.5 0 0 0-1.5 1.5V12A1.5 1.5 0 0 0 4 13.5h8a1.5 1.5 0 0 0 1.5-1.5V9.5A1.5 1.5 0 0 0 12 8h-.25a.75.75 0 0 1 0-1.5H12a3 3 0 0 1 3 3V12a3 3 0 0 1-3 3H4a3 3 0 0 1-3-3V9.5a3 3 0 0 1 3-3z')),
          h('button', { type: 'button', 'aria-label': '关闭 Bot 详情', onClick: closeInspector }, CloseGlyph())),
        shareStatus?.id === bot.id && h('p', { className: 'bots-share-status', role: 'status' }, shareStatus.text),
        h('div', { className: 'bots-inspector-identity' },
          h('button', { type: 'button', className: 'bots-inspector-avatar', 'aria-label': '编辑头像',
            'aria-expanded': avatarEditor === bot.id, ref: avatarEditorToggle,
            onClick: () => avatarEditor === bot.id ? closeAvatarEditor() : openAvatarEditor(bot.id) },
          botFace(bot, true, 64, true),
          h('span', { className: 'bots-avatar-pencil' }, actionIcon('M4 20l4-.8L20 7l-3-3L5 16l-1 4zm11-14 3 3'))),
          h(InspectorBotName, { bot, onRename: name => saveProfile(bot.id, { name }) }), bot.purpose && h('p', null, bot.purpose),
          avatarEditorLast === bot.id && h('div', { className: 'bots-avatar-editor', role: 'dialog', 'aria-label': '编辑头像',
            'data-open': avatarEditor === bot.id, 'aria-hidden': avatarEditor !== bot.id || undefined,
            ref: element => {
              avatarEditorRef.current = element;
              if (element) element.inert = avatarEditor !== bot.id;
            },
            onKeyDown: event => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              closeAvatarEditor();
            } },
            avatarShapes(bot, shape => void updateAvatar(bot.id, undefined, shape), true),
            avatarOptions(bot, value => void updateAvatar(bot.id, value), true),
            avatarError === bot.id && h('p', { role: 'alert', className: 'bots-avatar-error' }, '无法保存头像，请重试。'))),
        h(InspectorTabs, { prefix: 'dsh-bot', advancedLabel: '高级', label: 'Bot 详情页签', value: inspectorPage, onChange: setInspectorPage }),
        h('div', { role: 'tabpanel', id: 'dsh-bot-panel-details', 'aria-labelledby': 'dsh-bot-tab-details', hidden: inspectorPage !== 'details' },
          h('section', { className: 'bots-inspector-section' },
            bot.toolScope === 'conversation'
              ? h(React.Fragment, null, h('h3', null, '例行任务'), h(BotTrigger, { key: bot.id, bot }))
              : h('p', { className: 'bots-inspector-hint bots-inspector-empty-routines' }, '本机触发器不可用。')),
          h('section', { className: 'bots-inspector-section' },
            h(InspectorRuntime, { bot, device, onChange: engine => saveProfile(bot.id, { engine }) }))),
        h('div', { role: 'tabpanel', id: 'dsh-bot-panel-device', 'aria-labelledby': 'dsh-bot-tab-device', hidden: inspectorPage !== 'device' },
          h('section', { className: 'bots-device-card', 'aria-label': '运行设备' },
            h('strong', null, device?.label ?? bot.device),
            h('small', null, (device?.status === 'ready' ? '可用' : '离线') + ' · ' + bot.engine))),
        h('div', { role: 'tabpanel', id: 'dsh-bot-panel-advanced', 'aria-labelledby': 'dsh-bot-tab-advanced', hidden: inspectorPage !== 'advanced' },
          h('form', { onSubmit: event => void updateProfile(event, bot.id) },
            h('label', null, '名称', h('input', { name: 'name', required: true, maxLength: 80, defaultValue: bot.name })),
            h('label', null, '职责', h('textarea', { name: 'purpose', required: true, maxLength: 1000, defaultValue: bot.purpose })),
            h('label', null, '主机和 Agent', h('select', {
              name: 'runtime', defaultValue: JSON.stringify([bot.device, bot.engine]),
            },
            h('option', { value: JSON.stringify([bot.device, bot.engine]) }, '当前配置 · ' + bot.engine),
            ...devices.filter(device => device.status === 'ready').flatMap(device =>
              device.engines.filter(engine => device.id !== bot.device || engine !== bot.engine).map(engine => {
                const value = JSON.stringify([device.id, engine]);
                return h('option', { key: value, value }, device.label + ' · ' + engine);
              })))),
            bot.device === 'local' && bot.engine === 'ds-agent' &&
              (bot.toolScope === 'conversation' || devices.find(device => device.id === 'local')?.toolScopes?.includes('conversation')) &&
              h('label', null, '工具权限', h('select', { name: 'toolScope', defaultValue: bot.toolScope ?? 'default' },
                h('option', { value: 'default' }, '运行时默认'),
                h('option', { value: 'conversation' }, '仅会话'))),
            avatarOptions(bot, value => void updateAvatar(bot.id, value)),
            avatarShapes(bot, shape => void updateAvatar(bot.id, undefined, shape)),
            avatarError === bot.id && h('p', { role: 'alert', className: 'bots-avatar-error' }, '无法保存头像，请重试。'),
            h('p', null, bot.toolScope === 'conversation' ? '仅会话 · 外部工具已关闭' : (bot.device === 'local' ? (runtimePermissions[bot.engine] ?? '工具权限由目标设备配置。') : '工具权限由远程运行时执行。')),
            h('button', { type: 'submit' }, '保存配置'))));
    }
  }

  function InspectorTabs({ prefix, label, value, onChange, advancedLabel = '高级' }) {
    return h('div', { className: 'bots-inspector-nav', role: 'tablist', 'aria-label': label,
          onKeyDown: event => {
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            const tabs = [...event.currentTarget.querySelectorAll('[role=tab]')];
            const current = tabs.indexOf(event.target);
            if (current < 0) return;
            const next = ({
              ArrowLeft: (current + tabs.length - 1) % tabs.length,
              ArrowRight: (current + 1) % tabs.length,
              Home: 0, End: tabs.length - 1,
            })[event.key];
            if (next === undefined) return;
            event.preventDefault();
            tabs[next].click();
            tabs[next].focus();
          },
        },
          ...[['details', '详情'], ['device', '电脑'], ['advanced', advancedLabel]].map(([id, title]) =>
            h('button', { key: id, type: 'button', role: 'tab', id: prefix + '-tab-' + id,
              'aria-controls': prefix + '-panel-' + id, 'aria-selected': value === id,
              tabIndex: value === id ? 0 : -1, onClick: () => onChange(id) }, title)));
  }

  function CloseGlyph() {
    return filledIcon('M3.47 3.47a.75.75 0 0 1 1.06 0L8 6.94l3.47-3.47a.75.75 0 1 1 1.06 1.06L9.06 8l3.47 3.47a.75.75 0 1 1-1.06 1.06L8 9.06l-3.47 3.47a.75.75 0 0 1-1.06-1.06L6.94 8 3.47 4.53a.75.75 0 0 1 0-1.06');
  }

  function PlusGlyph() {
    return filledIcon('M8 1.75a.75.75 0 0 1 .75.75v4.75h4.75a.75.75 0 0 1 0 1.5H8.75v4.75a.75.75 0 0 1-1.5 0V8.75H2.5a.75.75 0 0 1 0-1.5h4.75V2.5A.75.75 0 0 1 8 1.75');
  }

  function filledIcon(path) {
    return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true },
      h('path', { fill: 'currentColor', d: path }));
  }

  function actionIcon(path) {
    return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', 'aria-hidden': true },
      h('path', { d: path }));
  }

  function BotIcon() {
    return h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', 'aria-hidden': true },
    h('rect', { x: 4, y: 7, width: 16, height: 13, rx: 4 }),
    h('path', { d: 'M12 7V4m-3 9h.01m6 0h.01M10 16h4M2 12v3m20-3v3' }));
  }

  const ClientRoot = createWorkspace(React, { transport, host, BotWorkbench: Bots, settings });
  let closing;
  const dispose = () => closing ??= Promise.allSettled([
    ClientRoot.dispose(), composerDrafts.flushAll(), settings.controller.dispose(),
  ]).then(() => {});
  return { ClientRoot, BotWorkbench: Bots, PluginReturn, BotIcon, openWorkspace: openBots, request, dispose };
}

/** Both hosts mount exactly the same root component. Disposal is idempotent. */
export function mountClient(container, renderer, React, ui) {
  const root = renderer.createRoot(container);
  root.render(React.createElement(ui.ClientRoot));
  let closing;
  return () => closing ??= Promise.resolve().then(() => ui.dispose?.()).finally(() => root.unmount());
}
