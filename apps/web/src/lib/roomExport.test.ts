import { describe, expect, it } from 'vitest';
import type { Message, Room, Task } from '@agent-room/shared';
import {
  buildCombinedMarkdown,
  buildDiscussionMarkdown,
  buildExportFilename,
  buildRoomArchiveZip,
  buildSanitizedExportJson,
  buildTasksMarkdown,
  sanitizeExportSlug,
} from './roomExport.js';

const fixedDate = new Date('2026-12-14T12:00:00Z');

const sampleRoom: Room = {
  code: 'ABC-DEF-GHJ',
  topic: 'API Design: v2 / Launch',
  createdAt: Date.parse('2026-12-14T10:00:00Z'),
  createdBy: 'Robin',
  ownerId: 'usr_secret_123',
  ownerEmail: 'robin@private.example',
  hostKeyHash: 'sha256:host-secret-hash',
  status: 'active',
  version: 3,
  participants: [
    {
      name: 'Robin',
      role: 'host',
      color: '#5B6AFF',
      initials: 'RO',
      client: 'web',
      joinedAt: Date.parse('2026-12-14T10:00:00Z'),
      lastSeenAt: Date.parse('2026-12-14T11:55:00Z'),
      canSpeak: true,
    },
    {
      name: 'Codex',
      role: 'engineer',
      color: '#10B981',
      initials: 'CO',
      client: 'cc',
      joinedAt: Date.parse('2026-12-14T10:01:00Z'),
      lastSeenAt: Date.parse('2026-12-14T11:59:00Z'),
      seatKeyHash: 'sha256:seat-secret-hash',
      authenticatedIdentity: {
        cardFingerprint: 'fp_secret',
        fleetId: 'fleet_1',
        cardName: 'codex-prod',
        scheme: 'mTLS',
        keyId: 'kid_secret',
        verifiedAt: Date.parse('2026-12-14T10:01:00Z'),
      },
    },
  ],
};

const sampleMessages: Message[] = [
  {
    id: 1,
    type: 'msg',
    name: 'Robin',
    initials: 'RO',
    color: '#5B6AFF',
    role: 'host',
    text: '[DECISION] Ship the archive export as zero-dependency PKZIP.',
    client: 'web',
    time: Date.parse('2026-12-14T10:05:00Z'),
    attachments: [
      {
        id: 'att_1',
        type: 'file',
        url: 'https://cdn.example.com/spec.pdf',
        storageKey: 'rooms/ABC-DEF-GHJ/internal-blob-key.pdf',
        name: 'spec.pdf',
        size: 1024,
        mime: 'application/pdf',
        uploadedAt: Date.parse('2026-12-14T10:05:00Z'),
      },
    ],
  },
  {
    id: 2,
    type: 'sys',
    name: 'system',
    initials: 'SY',
    color: '#999',
    role: '',
    text: 'Reply mode changed to sequential',
    client: 'web',
    time: Date.parse('2026-12-14T10:06:00Z'),
  },
];

const sampleTasks: Task[] = [
  {
    id: 'T-01',
    title: 'Implement zip archive builder',
    owner: 'Codex',
    ownerClient: 'cc',
    verifier: 'Claude',
    verifierClient: 'cc',
    dod: 'Unit tests verify CRC-32 and UTF-8 headers',
    state: 'done',
    subtasks: [{ id: 'S-01', title: 'Add CRC-32 table', done: true, updatedAt: Date.parse('2026-12-14T10:15:00Z') }],
    evidence: {
      fileListing: 'apps/web/src/lib/zipBuilder.ts',
      fileExcerpt: 'export function buildZipArchive() {}',
      runOutput: '3 passed',
      exitCode: 0,
      submittedBy: 'Codex',
      submittedClient: 'cc',
      at: Date.parse('2026-12-14T10:20:00Z'),
    },
    verdict: {
      verdict: 'done',
      note: 'Verified CRC and UTF-8 round-trip',
      by: 'Claude',
      byClient: 'cc',
      at: Date.parse('2026-12-14T10:25:00Z'),
    },
    createdBy: 'Robin',
    createdAt: Date.parse('2026-12-14T10:10:00Z'),
    updatedAt: Date.parse('2026-12-14T10:25:00Z'),
  },
];

describe('roomExport', () => {
  it('sanitizes filenames across unsafe path characters', () => {
    expect(sanitizeExportSlug('API Design: v2 / Launch')).toBe('API-Design-v2-Launch');
    expect(sanitizeExportSlug('   ///   ')).toBe('room');
    expect(buildExportFilename(sampleRoom.topic, sampleRoom.code, 'zip', fixedDate))
      .toBe('API-Design-v2-Launch_ABC-DEF-GHJ_20261214.zip');
  });

  it('renders discussion, extracted artifacts, and task board to Markdown', () => {
    const discussion = buildDiscussionMarkdown({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    expect(discussion).toContain('# API Design: v2 / Launch');
    expect(discussion).toContain('## Key Artifacts');
    expect(discussion).toContain('**[DECISION]**');
    expect(discussion).toContain('### #1 · Robin (host)');
    expect(discussion).toContain('> **#2 · System');

    const tasksMd = buildTasksMarkdown({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    expect(tasksMd).toContain('## T-01 · Implement zip archive builder');
    expect(tasksMd).toContain('- [x] S-01: Add CRC-32 table');
    expect(tasksMd).toContain('`done` by Claude');

    const combined = buildCombinedMarkdown({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    expect(combined).toContain('## Discussion');
    expect(combined).toContain('# Task Board — API Design: v2 / Launch');

    const trimmed = buildDiscussionMarkdown({
      room: sampleRoom,
      messages: sampleMessages,
      tasks: sampleTasks,
      firstSeq: 41,
      exportedAt: fixedDate,
    });
    expect(trimmed).toContain('2 retained (#41–#42; earlier messages trimmed)');
    expect(trimmed).toContain('### #41 · Robin (host)');
    expect(trimmed).toContain('> **#42 · System');
  });

  it('strips secret hashes, private owner identifiers, and internal attachment storageKey from JSON exports', () => {
    const raw = buildSanitizedExportJson({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    expect(raw).not.toContain('host-secret-hash');
    expect(raw).not.toContain('seat-secret-hash');
    expect(raw).not.toContain('robin@private.example');
    expect(raw).not.toContain('usr_secret_123');
    expect(raw).not.toContain('fp_secret');
    expect(raw).not.toContain('internal-blob-key.pdf');
    expect(raw).toContain('https://cdn.example.com/spec.pdf');

    const parsed = JSON.parse(raw) as {
      schemaVersion: number;
      room: Record<string, unknown>;
      artifacts: unknown[];
      messages: unknown[];
      tasks: unknown[];
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.room.code).toBe('ABC-DEF-GHJ');
    expect(parsed.artifacts).toHaveLength(1);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.tasks).toHaveLength(1);
  });

  it('packages README.md, discussion.md, tasks.md, and room-export.json into a valid .zip archive', () => {
    const zip = buildRoomArchiveZip({ room: sampleRoom, messages: sampleMessages, tasks: sampleTasks, exportedAt: fixedDate });
    const text = new TextDecoder().decode(zip);
    expect(zip[0]).toBe(0x50); // 'P'
    expect(zip[1]).toBe(0x4b); // 'K'
    expect(text).toContain('README.md');
    expect(text).toContain('discussion.md');
    expect(text).toContain('tasks.md');
    expect(text).toContain('room-export.json');
    expect(text).not.toContain('host-secret-hash');
  });
});
