import { expect, test, describe, beforeAll, afterAll, beforeEach } from "bun:test";
import { Pool } from 'pg';

// Test database setup
const TEST_DATABASE_URL = 'postgres://postgres:password@db:5432/mydatabase';
let testPool: Pool;

// Types
interface Output {
  address: string;
  value: number;
}

interface Input {
  txId: string;
  index: number;
}

interface Transaction {
  id: string;
  inputs: Array<Input>;
  outputs: Array<Output>;
}

interface Block {
  id: string;
  height: number;
  transactions: Array<Transaction>;
}

// Database helper functions
async function createTestTables() {
  await testPool.query(`
    CREATE TABLE IF NOT EXISTS blocks (
      id TEXT PRIMARY KEY,
      height INTEGER UNIQUE NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await testPool.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      block_id TEXT REFERENCES blocks(id) ON DELETE CASCADE,
      block_height INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await testPool.query(`
    CREATE TABLE IF NOT EXISTS transaction_outputs (
      id SERIAL PRIMARY KEY,
      transaction_id TEXT REFERENCES transactions(id) ON DELETE CASCADE,
      block_height INTEGER NOT NULL,
      output_index INTEGER NOT NULL,
      address TEXT NOT NULL,
      value NUMERIC NOT NULL,
      is_spent BOOLEAN DEFAULT FALSE,
      spent_by_transaction_id TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await testPool.query(`
    CREATE TABLE IF NOT EXISTS address_balances (
      address TEXT PRIMARY KEY,
      balance NUMERIC DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Create indexes
  await testPool.query(`
    CREATE INDEX IF NOT EXISTS idx_transaction_outputs_address ON transaction_outputs(address);
  `);
  await testPool.query(`
    CREATE INDEX IF NOT EXISTS idx_transaction_outputs_spent ON transaction_outputs(is_spent);
  `);
  await testPool.query(`
    CREATE INDEX IF NOT EXISTS idx_blocks_height ON blocks(height);
  `);
}

async function clearTestData() {
  await testPool.query('DELETE FROM address_balances');
  await testPool.query('DELETE FROM transaction_outputs');
  await testPool.query('DELETE FROM transactions');
  await testPool.query('DELETE FROM blocks');
}

async function getCurrentHeight(): Promise<number> {
  const result = await testPool.query('SELECT COALESCE(MAX(height), 0) as height FROM blocks');
  return parseInt(result.rows[0].height);
}

async function getAddressBalance(address: string): Promise<number> {
  const result = await testPool.query(
    'SELECT COALESCE(balance, 0) as balance FROM address_balances WHERE address = $1',
    [address]
  );
  return result.rows.length > 0 ? parseFloat(result.rows[0].balance) : 0;
}

function calculateBlockId(height: number, transactionIds: string[]): string {
  const { createHash } = require('crypto');
  const combined = height.toString() + transactionIds.join('');
  return createHash('sha256').update(combined).digest('hex');
}

async function calculateInputSum(inputs: Input[]): Promise<number> {
  if (inputs.length === 0) return 0;
  
  let sum = 0;
  for (const input of inputs) {
    const result = await testPool.query(
      `SELECT value FROM transaction_outputs 
       WHERE transaction_id = $1 AND output_index = $2 AND is_spent = FALSE`,
      [input.txId, input.index]
    );
    
    if (result.rows.length === 0) {
      throw new Error(`Input not found: ${input.txId}:${input.index}`);
    }
    
    sum += parseFloat(result.rows[0].value);
  }
  return sum;
}

async function processBlock(block: Block) {
  const client = await testPool.connect();
  
  try {
    await client.query('BEGIN');
    
    // Insert block
    await client.query(
      'INSERT INTO blocks (id, height) VALUES ($1, $2)',
      [block.id, block.height]
    );
    
    // Process each transaction
    for (const tx of block.transactions) {
      // Insert transaction
      await client.query(
        'INSERT INTO transactions (id, block_id, block_height) VALUES ($1, $2, $3)',
        [tx.id, block.id, block.height]
      );
      
      // Mark inputs as spent
      for (const input of tx.inputs) {
        await client.query(
          `UPDATE transaction_outputs 
           SET is_spent = TRUE, spent_by_transaction_id = $1 
           WHERE transaction_id = $2 AND output_index = $3`,
          [tx.id, input.txId, input.index]
        );
      }
      
      // Insert outputs
      for (let i = 0; i < tx.outputs.length; i++) {
        const output = tx.outputs[i];
        await client.query(
          `INSERT INTO transaction_outputs 
           (transaction_id, block_height, output_index, address, value) 
           VALUES ($1, $2, $3, $4, $5)`,
          [tx.id, block.height, i, output.address, output.value]
        );
      }
    }
    
    // Update address balances
    await updateAddressBalances(client, block);
    
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function updateAddressBalances(client: any, block: Block) {
  const addresses = new Set<string>();
  for (const tx of block.transactions) {
    for (const output of tx.outputs) {
      addresses.add(output.address);
    }
    for (const input of tx.inputs) {
      const result = await client.query(
        'SELECT address FROM transaction_outputs WHERE transaction_id = $1 AND output_index = $2',
        [input.txId, input.index]
      );
      if (result.rows.length > 0) {
        addresses.add(result.rows[0].address);
      }
    }
  }
  
  for (const address of addresses) {
    const result = await client.query(
      `SELECT COALESCE(SUM(CASE WHEN is_spent THEN 0 ELSE value END), 0) as balance 
       FROM transaction_outputs WHERE address = $1`,
      [address]
    );
    
    const balance = parseFloat(result.rows[0].balance);
    
    await client.query(
      `INSERT INTO address_balances (address, balance, updated_at) 
       VALUES ($1, $2, CURRENT_TIMESTAMP) 
       ON CONFLICT (address) 
       DO UPDATE SET balance = $2, updated_at = CURRENT_TIMESTAMP`,
      [address, balance]
    );
  }
}

async function rollbackToHeight(height: number) {
  const client = await testPool.connect();
  
  try {
    await client.query('BEGIN');
    
    await client.query(
      `UPDATE transaction_outputs 
       SET is_spent = FALSE, spent_by_transaction_id = NULL
       WHERE spent_by_transaction_id IN (
         SELECT t.id FROM transactions t 
         JOIN blocks b ON t.block_id = b.id 
         WHERE b.height > $1
       )`,
      [height]
    );
    
    await client.query(
      `DELETE FROM transaction_outputs 
       WHERE block_height > $1`,
      [height]
    );
    
    await client.query(
      `DELETE FROM transactions 
       WHERE block_height > $1`,
      [height]
    );
    
    await client.query(
      'DELETE FROM blocks WHERE height > $1',
      [height]
    );
    
    await client.query('DELETE FROM address_balances');
    
    const result = await client.query(
      `SELECT address, COALESCE(SUM(CASE WHEN is_spent THEN 0 ELSE value END), 0) as balance 
       FROM transaction_outputs 
       GROUP BY address`
    );
    
    for (const row of result.rows) {
      if (parseFloat(row.balance) > 0) {
        await client.query(
          'INSERT INTO address_balances (address, balance, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP)',
          [row.address, row.balance]
        );
      }
    }
    
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

describe('Database Layer Tests', () => {
  beforeAll(async () => {
    testPool = new Pool({
      connectionString: TEST_DATABASE_URL
    });
    
    await createTestTables();
  });

  afterAll(async () => {
    await testPool.end();
  });

  beforeEach(async () => {
    await clearTestData();
  });

  describe('Block Operations', () => {
    test('should insert block correctly', async () => {
      const block: Block = {
        id: 'block1',
        height: 1,
        transactions: []
      };

      await testPool.query(
        'INSERT INTO blocks (id, height) VALUES ($1, $2)',
        [block.id, block.height]
      );

      const result = await testPool.query('SELECT * FROM blocks WHERE id = $1', [block.id]);
      expect(result.rows.length).toBe(1);
      expect(result.rows[0].id).toBe(block.id);
      expect(result.rows[0].height).toBe(block.height);
    });

    test('should enforce unique height constraint', async () => {
      await testPool.query(
        'INSERT INTO blocks (id, height) VALUES ($1, $2)',
        ['block1', 1]
      );

      // This should fail due to unique constraint
      await expect(
        testPool.query(
          'INSERT INTO blocks (id, height) VALUES ($1, $2)',
          ['block2', 1]
        )
      ).rejects.toThrow();
    });

    test('should get current height correctly', async () => {
      expect(await getCurrentHeight()).toBe(0);

      await testPool.query(
        'INSERT INTO blocks (id, height) VALUES ($1, $2)',
        ['block1', 1]
      );

      expect(await getCurrentHeight()).toBe(1);

      await testPool.query(
        'INSERT INTO blocks (id, height) VALUES ($1, $2)',
        ['block2', 3]
      );

      expect(await getCurrentHeight()).toBe(3);
    });
  });

  describe('Transaction Operations', () => {
    test('should process coinbase transaction correctly', async () => {
      const block: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      await processBlock(block);

      // Check transaction was inserted
      const txResult = await testPool.query('SELECT * FROM transactions WHERE id = $1', ['tx1']);
      expect(txResult.rows.length).toBe(1);

      // Check output was inserted
      const outputResult = await testPool.query(
        'SELECT * FROM transaction_outputs WHERE transaction_id = $1',
        ['tx1']
      );
      expect(outputResult.rows.length).toBe(1);
      expect(outputResult.rows[0].address).toBe('addr1');
      expect(parseFloat(outputResult.rows[0].value)).toBe(10);
      expect(outputResult.rows[0].is_spent).toBe(false);

      // Check balance was updated
      const balance = await getAddressBalance('addr1');
      expect(balance).toBe(10);
    });

    test('should process transfer transaction correctly', async () => {
      // First, create a coinbase transaction
      const block1: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      await processBlock(block1);

      // Then create a transfer transaction
      const block2: Block = {
        id: calculateBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [
            { address: 'addr2', value: 4 },
            { address: 'addr3', value: 6 }
          ]
        }]
      };

      await processBlock(block2);

      // Check that input was marked as spent
      const inputResult = await testPool.query(
        'SELECT * FROM transaction_outputs WHERE transaction_id = $1 AND output_index = $2',
        ['tx1', 0]
      );
      expect(inputResult.rows.length).toBe(1);
      expect(inputResult.rows[0].is_spent).toBe(true);
      expect(inputResult.rows[0].spent_by_transaction_id).toBe('tx2');

      // Check that outputs were created
      const outputResult = await testPool.query(
        'SELECT * FROM transaction_outputs WHERE transaction_id = $1',
        ['tx2']
      );
      expect(outputResult.rows.length).toBe(2);

      // Check balances
      expect(await getAddressBalance('addr1')).toBe(0);
      expect(await getAddressBalance('addr2')).toBe(4);
      expect(await getAddressBalance('addr3')).toBe(6);
    });

    test('should handle transaction rollback correctly', async () => {
      // Create multiple blocks
      const block1: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      const block2: Block = {
        id: calculateBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [
            { address: 'addr2', value: 4 },
            { address: 'addr3', value: 6 }
          ]
        }]
      };

      const block3: Block = {
        id: calculateBlockId(3, ['tx3']),
        height: 3,
        transactions: [{
          id: 'tx3',
          inputs: [{ txId: 'tx2', index: 1 }],
          outputs: [
            { address: 'addr4', value: 2 },
            { address: 'addr5', value: 2 },
            { address: 'addr6', value: 2 }
          ]
        }]
      };

      await processBlock(block1);
      await processBlock(block2);
      await processBlock(block3);

      // Verify initial state
      expect(await getAddressBalance('addr1')).toBe(0);
      expect(await getAddressBalance('addr2')).toBe(4);
      expect(await getAddressBalance('addr3')).toBe(0);
      expect(await getAddressBalance('addr4')).toBe(2);
      expect(await getAddressBalance('addr5')).toBe(2);
      expect(await getAddressBalance('addr6')).toBe(2);

      // Rollback to height 2
      await rollbackToHeight(2);

      // Verify rollback state
      expect(await getCurrentHeight()).toBe(2);
      expect(await getAddressBalance('addr1')).toBe(0);
      expect(await getAddressBalance('addr2')).toBe(4);
      expect(await getAddressBalance('addr3')).toBe(6);
      expect(await getAddressBalance('addr4')).toBe(0);
      expect(await getAddressBalance('addr5')).toBe(0);
      expect(await getAddressBalance('addr6')).toBe(0);

      // Verify that tx1 output is unspent again
      const inputResult = await testPool.query(
        'SELECT * FROM transaction_outputs WHERE transaction_id = $1 AND output_index = $2',
        ['tx1', 0]
      );
      expect(inputResult.rows.length).toBe(1);
      expect(inputResult.rows[0].is_spent).toBe(false);
      expect(inputResult.rows[0].spent_by_transaction_id).toBe(null);
    });
  });

  describe('Address Balance Operations', () => {
    test('should return zero balance for non-existent address', async () => {
      const balance = await getAddressBalance('nonexistent');
      expect(balance).toBe(0);
    });

    test('should update balance correctly after multiple transactions', async () => {
      // Create multiple transactions affecting the same address
      const block1: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      const block2: Block = {
        id: calculateBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [],
          outputs: [{ address: 'addr1', value: 5 }]
        }]
      };

      await processBlock(block1);
      expect(await getAddressBalance('addr1')).toBe(10);

      await processBlock(block2);
      expect(await getAddressBalance('addr1')).toBe(15);
    });

    test('should handle complex transaction chains', async () => {
      // Create a complex chain: addr1 -> addr2 -> addr3 -> addr1
      const block1: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 100 }]
        }]
      };

      const block2: Block = {
        id: calculateBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [{ address: 'addr2', value: 100 }]
        }]
      };

      const block3: Block = {
        id: calculateBlockId(3, ['tx3']),
        height: 3,
        transactions: [{
          id: 'tx3',
          inputs: [{ txId: 'tx2', index: 0 }],
          outputs: [{ address: 'addr3', value: 100 }]
        }]
      };

      const block4: Block = {
        id: calculateBlockId(4, ['tx4']),
        height: 4,
        transactions: [{
          id: 'tx4',
          inputs: [{ txId: 'tx3', index: 0 }],
          outputs: [{ address: 'addr1', value: 100 }]
        }]
      };

      await processBlock(block1);
      await processBlock(block2);
      await processBlock(block3);
      await processBlock(block4);

      // Final balances
      expect(await getAddressBalance('addr1')).toBe(100);
      expect(await getAddressBalance('addr2')).toBe(0);
      expect(await getAddressBalance('addr3')).toBe(0);
    });
  });

  describe('Database Constraints and Integrity', () => {
    test('should maintain referential integrity', async () => {
      // Try to insert transaction without block
      await expect(
        testPool.query(
          'INSERT INTO transactions (id, block_id, block_height) VALUES ($1, $2, $3)',
          ['tx1', 'nonexistent_block', 1]
        )
      ).rejects.toThrow();
    });

    test('should handle concurrent transactions safely', async () => {
      const block: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      // Process the same block twice - second should fail due to unique constraint
      await processBlock(block);
      
      await expect(processBlock(block)).rejects.toThrow();
    });

    test('should maintain data consistency after rollback', async () => {
      const block1: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      const block2: Block = {
        id: calculateBlockId(2, ['tx2']),
        height: 2,
        transactions: [{
          id: 'tx2',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [{ address: 'addr2', value: 10 }]
        }]
      };

      await processBlock(block1);
      await processBlock(block2);

      // Rollback
      await rollbackToHeight(1);

      // Verify data consistency
      const blockCount = await testPool.query('SELECT COUNT(*) FROM blocks');
      expect(parseInt(blockCount.rows[0].count)).toBe(1);

      const txCount = await testPool.query('SELECT COUNT(*) FROM transactions');
      expect(parseInt(txCount.rows[0].count)).toBe(1);

      const outputCount = await testPool.query('SELECT COUNT(*) FROM transaction_outputs');
      expect(parseInt(outputCount.rows[0].count)).toBe(1);

      const balanceCount = await testPool.query('SELECT COUNT(*) FROM address_balances');
      expect(parseInt(balanceCount.rows[0].count)).toBe(1);
    });
  });
});
