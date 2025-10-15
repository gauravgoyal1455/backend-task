import { expect, test, describe } from "bun:test";

describe('Basic Test Suite', () => {
  test('should pass basic arithmetic', () => {
    expect(2 + 2).toBe(4);
  });

  test('should verify test environment is working', () => {
    expect(true).toBe(true);
  });
});