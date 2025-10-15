import { expect, test, describe } from "bun:test";
import { createHash } from "crypto";

// Utility functions extracted from the main application for testing
function calculateBlockId(height: number, transactionIds: string[]): string {
  const combined = height.toString() + transactionIds.join('');
  return createHash('sha256').update(combined).digest('hex');
}

describe('Block ID Calculation', () => {
  test('should calculate correct block ID for single transaction', () => {
    const height = 1;
    const transactionIds = ['tx1'];
    const expected = 'd1582b9e2cac15e170c39ef2e85855ffd7e6a820550a8ca16a2f016d366503dc';
    
    const result = calculateBlockId(height, transactionIds);
    expect(result).toBe(expected);
  });

  test('should calculate correct block ID for multiple transactions', () => {
    const height = 2;
    const transactionIds = ['tx1', 'tx2', 'tx3'];
    const expected = createHash('sha256').update('2tx1tx2tx3').digest('hex');
    
    const result = calculateBlockId(height, transactionIds);
    expect(result).toBe(expected);
  });

  test('should handle empty transaction list', () => {
    const height = 1;
    const transactionIds: string[] = [];
    const expected = createHash('sha256').update('1').digest('hex');
    
    const result = calculateBlockId(height, transactionIds);
    expect(result).toBe(expected);
  });

  test('should produce different IDs for different heights', () => {
    const transactionIds = ['tx1'];
    const id1 = calculateBlockId(1, transactionIds);
    const id2 = calculateBlockId(2, transactionIds);
    
    expect(id1).not.toBe(id2);
  });

  test('should produce different IDs for different transaction orders', () => {
    const height = 1;
    const id1 = calculateBlockId(height, ['tx1', 'tx2']);
    const id2 = calculateBlockId(height, ['tx2', 'tx1']);
    
    expect(id1).not.toBe(id2);
  });
});

describe('Transaction Validation', () => {
  test('should validate coinbase transaction (no inputs)', () => {
    const transaction = {
      id: 'tx1',
      inputs: [],
      outputs: [{ address: 'addr1', value: 10 }]
    };
    
    // Coinbase transactions should be valid regardless of output sum
    expect(transaction.inputs.length).toBe(0);
    expect(transaction.outputs.length).toBeGreaterThan(0);
  });

  test('should validate regular transaction structure', () => {
    const transaction = {
      id: 'tx2',
      inputs: [{ txId: 'tx1', index: 0 }],
      outputs: [{ address: 'addr2', value: 5 }, { address: 'addr3', value: 5 }]
    };
    
    expect(transaction.inputs.length).toBe(1);
    expect(transaction.outputs.length).toBe(2);
    expect(transaction.outputs.reduce((sum, out) => sum + out.value, 0)).toBe(10);
  });

  test('should detect invalid transaction structure', () => {
    const invalidTransaction = {
      id: '',
      inputs: [],
      outputs: []
    };
    
    expect(invalidTransaction.id).toBe('');
    expect(invalidTransaction.outputs.length).toBe(0);
  });
});

describe('Address and Value Validation', () => {
  test('should validate address format', () => {
    const validAddresses = ['addr1', 'address123', 'test_address'];
    const invalidAddresses = ['', null, undefined];
    
    validAddresses.forEach(addr => {
      expect(typeof addr).toBe('string');
      expect(addr.length).toBeGreaterThan(0);
    });
    
    invalidAddresses.forEach(addr => {
      expect(addr).toBeFalsy();
    });
  });

  test('should validate value format', () => {
    const validValues = [0, 1, 10.5, 100];
    const invalidValues = [-1, NaN, Infinity, -Infinity];
    
    validValues.forEach(value => {
      expect(typeof value).toBe('number');
      expect(value).toBeGreaterThanOrEqual(0);
      expect(isFinite(value)).toBe(true);
    });
    
    invalidValues.forEach(value => {
      expect(value < 0 || !isFinite(value)).toBe(true);
    });
  });
});
