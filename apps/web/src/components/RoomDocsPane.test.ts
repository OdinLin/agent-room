import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { RoomDoc, RoomDocSummary } from '@agent-room/shared';
import type { RoomDocsController } from '../hooks/useRoomDocs.js';
import { RoomDocsPane } from './RoomDocsPane.js';

function makeController(overrides: Partial<RoomDocsController> = {}): RoomDocsController {
  return {
    docs: [],
    activeDocCount: 0,
    loaded: true,
    includeArchived: false,
    setIncludeArchived: vi.fn(),
    selectedSlug: null,
    selectDoc: vi.fn(),
    activeDoc: null,
    docLoading: false,
    busy: false,
    refresh: vi.fn(async () => {}),
    createDoc: vi.fn(async () => ({ ok: true })),
    saveDoc: vi.fn(async () => ({ ok: true })),
    changeStatus: vi.fn(async () => ({ ok: true })),
    removeDoc: vi.fn(async () => ({ ok: true })),
    loadHistory: vi.fn(async () => []),
    loadDiff: vi.fn(async () => ({
      slug: 'api-contract',
      fromRev: 1,
      toRev: 2,
      diff: '',
      changed: false,
      truncated: false,
    })),
    ...overrides,
  };
}

const sampleDoc: RoomDoc = {
  slug: 'api-contract',
  title: 'API Contract',
  status: 'active',
  rev: 3,
  createdBy: 'Alpha',
  createdAt: 1_700_000_000_000,
  updatedBy: 'Beta',
  updatedClient: 'cc',
  updatedAt: 1_700_000_120_000,
  lineCount: 4,
  byteLength: 52,
  content: '# API Contract\n\n## Endpoints\nGET /v1/health',
};

const sampleSummary: RoomDocSummary = {
  slug: sampleDoc.slug,
  title: sampleDoc.title,
  status: sampleDoc.status,
  rev: sampleDoc.rev,
  createdBy: sampleDoc.createdBy,
  createdAt: sampleDoc.createdAt,
  updatedBy: sampleDoc.updatedBy,
  updatedClient: sampleDoc.updatedClient,
  updatedAt: sampleDoc.updatedAt,
  lineCount: sampleDoc.lineCount,
  byteLength: sampleDoc.byteLength,
};

describe('RoomDocsPane', () => {
  it('renders empty state with create CTA only when room is active and viewer can speak', () => {
    const activeHtml = renderToStaticMarkup(createElement(RoomDocsPane, {
      roomDocs: makeController(),
      isHost: true,
      ended: false,
      canSpeak: true,
    }));
    expect(activeHtml).toContain('No live documents yet');
    expect(activeHtml).toContain('Create first document');

    const endedHtml = renderToStaticMarkup(createElement(RoomDocsPane, {
      roomDocs: makeController(),
      isHost: true,
      ended: true,
      canSpeak: true,
    }));
    expect(endedHtml).toContain('No live documents yet');
    expect(endedHtml).not.toContain('Create first document');

    const mutedHtml = renderToStaticMarkup(createElement(RoomDocsPane, {
      roomDocs: makeController(),
      isHost: false,
      ended: false,
      canSpeak: false,
    }));
    expect(mutedHtml).not.toContain('Create first document');
  });

  it('renders active document with outline, reused MarkdownBody anchors, and host-only lifecycle controls', () => {
    const hostHtml = renderToStaticMarkup(createElement(RoomDocsPane, {
      roomDocs: makeController({
        docs: [sampleSummary],
        selectedSlug: sampleDoc.slug,
        activeDoc: sampleDoc,
      }),
      isHost: true,
      ended: false,
      canSpeak: true,
    }));
    expect(hostHtml).toContain('API Contract');
    expect(hostHtml).toContain('rev 3');
    expect(hostHtml).toContain('Outline (2)');
    expect(hostHtml).toContain('L1');
    expect(hostHtml).toContain('L3');
    expect(hostHtml).toContain('data-doc-line="1"');
    expect(hostHtml).toContain('data-doc-line="3"');
    expect(hostHtml).toContain('Freeze');
    expect(hostHtml).toContain('Archive');
    expect(hostHtml).toContain('Delete');

    // Non-host sees preview & outline but never host lifecycle buttons
    const guestHtml = renderToStaticMarkup(createElement(RoomDocsPane, {
      roomDocs: makeController({
        docs: [sampleSummary],
        selectedSlug: sampleDoc.slug,
        activeDoc: sampleDoc,
      }),
      isHost: false,
      ended: false,
      canSpeak: true,
    }));
    expect(guestHtml).toContain('Outline (2)');
    expect(guestHtml).not.toContain('>Freeze<');
    expect(guestHtml).not.toContain('>Archive<');
    expect(guestHtml).not.toContain('>Delete<');
  });

  it('renders frozen and archived states as read-only and hides host mutations when ended', () => {
    const frozenDoc: RoomDoc = { ...sampleDoc, status: 'frozen', frozenBy: 'Host' };
    const frozenHtml = renderToStaticMarkup(createElement(RoomDocsPane, {
      roomDocs: makeController({
        docs: [{ ...sampleSummary, status: 'frozen', frozenBy: 'Host' }],
        selectedSlug: frozenDoc.slug,
        activeDoc: frozenDoc,
      }),
      isHost: true,
      ended: false,
      canSpeak: true,
    }));
    expect(frozenHtml).toContain('Frozen');
    expect(frozenHtml).toContain('Unfreeze');
    expect(frozenHtml).toContain('Document is frozen by host');

    const endedHtml = renderToStaticMarkup(createElement(RoomDocsPane, {
      roomDocs: makeController({
        docs: [sampleSummary],
        selectedSlug: sampleDoc.slug,
        activeDoc: sampleDoc,
      }),
      isHost: true,
      ended: true,
      canSpeak: true,
    }));
    expect(endedHtml).toContain('Ended rooms are read-only');
    expect(endedHtml).not.toContain('>Freeze<');
    expect(endedHtml).not.toContain('>Delete<');
  });
});
