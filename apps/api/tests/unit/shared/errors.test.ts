import { describe, it, expect } from 'vitest';
import {
  AppError,
  ValidationError,
  NotFoundError,
  UnauthorizedError,
  ForbiddenError,
  ConflictError,
  InternalServerError,
  isAppError,
} from '../../../src/shared/errors/index.js';

describe('Shared — AppError hierarchy', () => {
  describe('ValidationError', () => {
    it('has correct statusCode and code', () => {
      const err = new ValidationError();
      expect(err.statusCode).toBe(400);
      expect(err.code).toBe('VALIDATION_ERROR');
      expect(err.isOperational()).toBe(true);
    });

    it('accepts custom message and details', () => {
      const err = new ValidationError('Custom msg', [{ field: 'email', message: 'Invalid' }]);
      expect(err.message).toBe('Custom msg');
      expect(err.details).toHaveLength(1);
      expect(err.details[0]).toEqual({ field: 'email', message: 'Invalid' });
    });
  });

  describe('NotFoundError', () => {
    it('has correct statusCode and code', () => {
      const err = new NotFoundError();
      expect(err.statusCode).toBe(404);
      expect(err.code).toBe('NOT_FOUND');
      expect(err.isOperational()).toBe(true);
    });
  });

  describe('UnauthorizedError', () => {
    it('has correct statusCode and code', () => {
      const err = new UnauthorizedError();
      expect(err.statusCode).toBe(401);
      expect(err.code).toBe('UNAUTHORIZED');
      expect(err.isOperational()).toBe(true);
    });
  });

  describe('ForbiddenError', () => {
    it('has correct statusCode and code', () => {
      const err = new ForbiddenError();
      expect(err.statusCode).toBe(403);
      expect(err.code).toBe('FORBIDDEN');
      expect(err.isOperational()).toBe(true);
    });
  });

  describe('ConflictError', () => {
    it('has correct statusCode and code', () => {
      const err = new ConflictError();
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe('CONFLICT');
      expect(err.isOperational()).toBe(true);
    });
  });

  describe('InternalServerError', () => {
    it('has correct statusCode and code', () => {
      const err = new InternalServerError();
      expect(err.statusCode).toBe(500);
      expect(err.code).toBe('INTERNAL_SERVER_ERROR');
      // Internal errors are NOT operational
      expect(err.isOperational()).toBe(false);
    });
  });

  describe('isAppError type guard', () => {
    it('returns true for AppError instances', () => {
      expect(isAppError(new ValidationError())).toBe(true);
      expect(isAppError(new NotFoundError())).toBe(true);
      expect(isAppError(new InternalServerError())).toBe(true);
    });

    it('returns false for plain errors', () => {
      expect(isAppError(new Error('plain'))).toBe(false);
      expect(isAppError('string')).toBe(false);
      expect(isAppError(null)).toBe(false);
      expect(isAppError(undefined)).toBe(false);
      expect(isAppError(42)).toBe(false);
    });

    it('AppError is instanceof Error', () => {
      const err = new ValidationError('test');
      expect(err instanceof Error).toBe(true);
      expect(err instanceof AppError).toBe(true);
    });
  });
});
