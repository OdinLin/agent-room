// The room screen re-renders on every keystroke in the draft box. With a long
// history that made typing lag (issue #72), so a bubble must skip re-rendering
// while its message is unchanged.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Message } from '@agent-room/shared';
import { extractDocOutline } from '@agent-room/shared';
import { Bubble, MarkdownBody, MentionNamesProvider, ambiguousParticipantNames, countBubbleMatches } from './Bubble.js';

const message = {
  id: 1, type: 'msg', name: 'Robin', initials: 'RO', color: '#111', role: 'host', text: 'Hello **room**', client: 'web', time: 0,
} as Message;

describe('Bubble', () => {
  it('is memoized, so an unchanged message is not rendered again', () => {
    expect((Bubble as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
  });

  it('still renders a message, and marks a name two clients share', () => {
    const plain = renderToStaticMarkup(createElement(Bubble, { message, self: false, ambiguousNames: new Set<string>() }));
    expect(plain).toContain('Robin');
    expect(plain).not.toContain('· web');
    const marked = renderToStaticMarkup(createElement(Bubble, { message, self: false, ambiguousNames: new Set(['Robin']) }));
    expect(marked).toContain('· web');
  });

  it('keeps standard bubble width by default and expands when widthMode is wide', () => {
    const stdHtml = renderToStaticMarkup(createElement(Bubble, { message, self: false, widthMode: 'standard' }));
    expect(stdHtml).toContain('max-w-[min(640px,86%)]');
    const wideHtml = renderToStaticMarkup(createElement(Bubble, { message, self: false, widthMode: 'wide' }));
    expect(wideHtml).toContain('max-w-[96%]');
  });

  it('highlights matching keywords in prose, inline code, URLs, mentions, fenced code, and system messages with exact count parity', () => {
    const rich = {
      ...message,
      text: 'İstanbul @deploy-bot check `deployTarget` at https://deploy.example.com\n```ts\nconst deployTarget = true;\n```',
    } as Message;
    const mentionNames = 'deploy-bot';
    const expected = countBubbleMatches(rich, 'deploy', mentionNames);
    expect(expected).toBe(4);

    const hitHtml = renderToStaticMarkup(
      createElement(
        MentionNamesProvider,
        { value: mentionNames },
        createElement(Bubble, {
          message: rich,
          self: false,
          highlightQuery: 'deploy',
          activeLocalHitIndex: 2,
        }),
      ),
    );
    expect((hitHtml.match(/data-search-hit="true"/g) ?? []).length).toBe(expected);
    expect((hitHtml.match(/data-search-active="true"/g) ?? []).length).toBe(1);
    expect(hitHtml).toContain('search-hit-active');

    const sysMsg = {
      ...message,
      id: 2,
      type: 'sys',
      text: 'Reply mode changed to open',
      metadata: { eventType: 'mode_changed', modeAtSend: 'sequential' },
    } as Message;
    expect(countBubbleMatches(sysMsg, 'sequential')).toBe(1);
    const sysHtml = renderToStaticMarkup(createElement(Bubble, {
      message: sysMsg,
      self: false,
      highlightQuery: 'sequential',
      activeLocalHitIndex: 0,
    }));
    expect((sysHtml.match(/data-search-hit="true"/g) ?? []).length).toBe(1);
    expect((sysHtml.match(/data-search-active="true"/g) ?? []).length).toBe(1);

    const clearedHtml = renderToStaticMarkup(createElement(Bubble, { message: rich, self: false, highlightQuery: '' }));
    expect(clearedHtml).not.toContain('data-search-hit');
  });

  it('renders #seq anchor, touch-accessible permalink actions, and jump highlight when provided', () => {
    const html = renderToStaticMarkup(createElement(Bubble, {
      message,
      self: false,
      seq: 512,
      roomCode: 'ABC-DEF-GHJ',
      highlighted: true,
    }));
    expect(html).toContain('id="msg-seq-512"');
    expect(html).toContain('data-msg-seq="512"');
    expect(html).toContain('#512');
    expect(html).toContain('Copy link');
    expect(html).toContain('bubble-actions');
    expect(html).toContain('msg-jump-highlight');
  });
});

describe('MarkdownBody (docMode)', () => {
  it('renders headings with 1:1 extractDocOutline line anchors, skips fenced code headings, and preserves literal escapes', () => {
    const doc = [
      '# Spec Title',
      '',
      '```md',
      '# Not a real heading',
      '```',
      '',
      '~~~bash',
      '## Also inside tilde fence',
      '~~~',
      '',
      '## Endpoints ##',
      '> Note: literal \\n stays escaped',
      '',
      '---',
      '',
      '| Method | Path |',
      '| --- | --- |',
      '| GET | `/health` |',
      '## Foo | Bar',
    ].join('\n');

    const outline = extractDocOutline(doc);
    expect(outline.map(o => [o.level, o.heading, o.startLine])).toEqual([
      [1, 'Spec Title', 1],
      [2, 'Endpoints', 11],
      [2, 'Foo | Bar', 19],
    ]);

    const html = renderToStaticMarkup(createElement(MarkdownBody, {
      text: doc,
      docMode: true,
      headingIdPrefix: 'doc-spec-line-',
    }));
    expect(html).toContain('<h1 id="doc-spec-line-1" data-doc-line="1"');
    expect(html).toContain('<h2 id="doc-spec-line-11" data-doc-line="11"');
    expect(html).toContain('<h2 id="doc-spec-line-19" data-doc-line="19"');
    expect(html).not.toContain('data-doc-line="4"');
    expect(html).not.toContain('data-doc-line="8"');
    expect(html).toContain('<blockquote');
    expect(html).toContain('literal \\n stays escaped');
    expect(html).toContain('<hr');
    expect(html).toContain('<table');
  });
});

describe('ambiguousParticipantNames', () => {
  it('lists names held by more than one client', () => {
    const names = ambiguousParticipantNames([
      { name: 'Robin', client: 'web' }, { name: 'Robin', client: 'cc' }, { name: 'Codex', client: 'cc' }, { name: 'Codex', client: 'cc' },
    ]);
    expect([...names]).toEqual(['Robin']);
    expect(ambiguousParticipantNames([]).size).toBe(0);
  });
});
