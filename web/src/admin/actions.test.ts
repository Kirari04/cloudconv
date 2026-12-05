import { describe, expect, it } from 'vitest';
import { dangerConfirmationValid } from './components';
import { jobCancelAvailable, jobRemoveAvailable } from './jobs';
import { uploadCancelAvailable } from './uploads';
import { protectedUserAction } from './users';
import { joinBytes, splitBytes, validateSetting } from './settings';
import type { UploadRecord, UserRecord } from './api';

describe('admin action availability', () => {
  it('validates destructive confirmations exactly', () => {
    expect(dangerConfirmationValid('abc12345', 'abc12345')).toBe(true);
    expect(dangerConfirmationValid('abc12345', 'abc1234')).toBe(false);
  });

  it('allows expected job actions by status', () => {
    expect(jobCancelAvailable({ status: 'converting' })).toBe(true);
    expect(jobRemoveAvailable({ status: 'converting' })).toBe(true);
    expect(jobCancelAvailable({ status: 'removed' })).toBe(false);
    expect(jobRemoveAvailable({ status: 'removed' })).toBe(false);
  });

  it('allows upload cancel for active uploads', () => {
    expect(uploadCancelAvailable({ status: 'uploading' } as UploadRecord)).toBe(true);
  });

  it('protects self user actions', () => {
    const current = { id: 'u1', email: 'admin@example.com', role: 'admin' as const, disabled: false };
    const user = { ...current, createdAt: '', updatedAt: '' } as UserRecord;
    expect(protectedUserAction(user, current, 'disable')).toContain('disable');
    expect(protectedUserAction(user, current, 'delete')).toContain('delete');
  });
});

describe('settings editor', () => {
  it('round-trips byte sizes through value and unit', () => {
    expect(splitBytes('10737418240')).toEqual({ value: '10', unit: 'GB' });
    expect(splitBytes('16777216')).toEqual({ value: '16', unit: 'MB' });
    expect(joinBytes('10', 'GB')).toBe('10737418240');
    expect(joinBytes('1.5', 'KB')).toBe('1536');
    expect(joinBytes('-1', 'MB')).toBe('');
  });

  it('validates numeric settings before saving', () => {
    expect(validateSetting('max_concurrent_jobs', '0')).toContain('at least 1');
    expect(validateSetting('max_concurrent_jobs', '2.5')).toContain('whole number');
    expect(validateSetting('max_concurrent_jobs', '')).toContain('Enter');
    expect(validateSetting('max_concurrent_jobs', '4')).toBe('');
    expect(validateSetting('public_uploads_enabled', 'false')).toBe('');
  });

  it('keeps upload cancel available until an upload is canceled', () => {
    expect(uploadCancelAvailable({ status: 'complete' } as UploadRecord)).toBe(true);
    expect(uploadCancelAvailable({ status: 'canceled' } as UploadRecord)).toBe(false);
  });
});
