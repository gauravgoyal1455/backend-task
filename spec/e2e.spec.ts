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

describe('End-to-End Blockchain Scenarios', () => {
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

  describe('Complete Blockchain Flow', () => {
    test('should handle the complete example from README', async () => {
      // Block 1: Coinbase transaction - addr1 receives 10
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
      expect(await getCurrentHeight()).toBe(1);
      expect(await getAddressBalance('addr1')).toBe(10);

      // Block 2: Transfer transaction - addr1 sends 10, addr2 gets 4, addr3 gets 6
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
      expect(await getCurrentHeight()).toBe(2);
      expect(await getAddressBalance('addr1')).toBe(0);
      expect(await getAddressBalance('addr2')).toBe(4);
      expect(await getAddressBalance('addr3')).toBe(6);

      // Block 3: Another transfer - addr3 sends 6, splits to addr4, addr5, addr6
      const block3: Block = {
        id: calculateBlockId(3, ['tx3']),
        height: 3,
        transactions: [{
          id: 'tx3',
          inputs: [{ txId: 'tx2', index: 1 }], // addr3's output from tx2
          outputs: [
            { address: 'addr4', value: 2 },
            { address: 'addr5', value: 2 },
            { address: 'addr6', value: 2 }
          ]
        }]
      };

      await processBlock(block3);
      expect(await getCurrentHeight()).toBe(3);
      expect(await getAddressBalance('addr1')).toBe(0);
      expect(await getAddressBalance('addr2')).toBe(4);
      expect(await getAddressBalance('addr3')).toBe(0);
      expect(await getAddressBalance('addr4')).toBe(2);
      expect(await getAddressBalance('addr5')).toBe(2);
      expect(await getAddressBalance('addr6')).toBe(2);

      // Rollback to height 2
      await rollbackToHeight(2);
      expect(await getCurrentHeight()).toBe(2);
      expect(await getAddressBalance('addr1')).toBe(0);
      expect(await getAddressBalance('addr2')).toBe(4);
      expect(await getAddressBalance('addr3')).toBe(6);
      expect(await getAddressBalance('addr4')).toBe(0);
      expect(await getAddressBalance('addr5')).toBe(0);
      expect(await getAddressBalance('addr6')).toBe(0);
    });

    test('should handle complex multi-transaction blocks', async () => {
      // Block with multiple transactions
      const block1: Block = {
        id: calculateBlockId(1, ['tx1', 'tx2']),
        height: 1,
        transactions: [
          {
            id: 'tx1',
            inputs: [],
            outputs: [{ address: 'addr1', value: 50 }]
          },
          {
            id: 'tx2',
            inputs: [],
            outputs: [{ address: 'addr2', value: 30 }]
          }
        ]
      };

      await processBlock(block1);
      expect(await getCurrentHeight()).toBe(1);
      expect(await getAddressBalance('addr1')).toBe(50);
      expect(await getAddressBalance('addr2')).toBe(30);

      // Block with mixed transactions
      const block2: Block = {
        id: calculateBlockId(2, ['tx3', 'tx4']),
        height: 2,
        transactions: [
          {
            id: 'tx3',
            inputs: [{ txId: 'tx1', index: 0 }],
            outputs: [{ address: 'addr3', value: 50 }]
          },
          {
            id: 'tx4',
            inputs: [],
            outputs: [{ address: 'addr4', value: 20 }]
          }
        ]
      };

      await processBlock(block2);
      expect(await getCurrentHeight()).toBe(2);
      expect(await getAddressBalance('addr1')).toBe(0);
      expect(await getAddressBalance('addr2')).toBe(30);
      expect(await getAddressBalance('addr3')).toBe(50);
      expect(await getAddressBalance('addr4')).toBe(20);
    });

    test('should handle fork scenario with rollback', async () => {
      // Create initial chain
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

      await processBlock(block1);
      await processBlock(block2);
      await processBlock(block3);

      // Verify chain state
      expect(await getCurrentHeight()).toBe(3);
      expect(await getAddressBalance('addr1')).toBe(0);
      expect(await getAddressBalance('addr2')).toBe(0);
      expect(await getAddressBalance('addr3')).toBe(100);

      // Rollback to height 1 (fork scenario)
      await rollbackToHeight(1);

      // Verify fork state
      expect(await getCurrentHeight()).toBe(1);
      expect(await getAddressBalance('addr1')).toBe(100);
      expect(await getAddressBalance('addr2')).toBe(0);
      expect(await getAddressBalance('addr3')).toBe(0);

      // Add new chain from height 2
      const block2New: Block = {
        id: calculateBlockId(2, ['tx4']),
        height: 2,
        transactions: [{
          id: 'tx4',
          inputs: [{ txId: 'tx1', index: 0 }],
          outputs: [{ address: 'addr4', value: 100 }]
        }]
      };

      await processBlock(block2New);
      expect(await getCurrentHeight()).toBe(2);
      expect(await getAddressBalance('addr1')).toBe(0);
      expect(await getAddressBalance('addr4')).toBe(100);
    });
  });

  describe('Edge Cases and Error Scenarios', () => {
    test('should handle double-spending attempts', async () => {
      // Create initial transaction
      const block1: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 100 }]
        }]
      };

      await processBlock(block1);

      // Try to spend the same output twice in the same block
      const block2: Block = {
        id: calculateBlockId(2, ['tx2', 'tx3']),
        height: 2,
        transactions: [
          {
            id: 'tx2',
            inputs: [{ txId: 'tx1', index: 0 }],
            outputs: [{ address: 'addr2', value: 100 }]
          },
          {
            id: 'tx3',
            inputs: [{ txId: 'tx1', index: 0 }], // Double spend!
            outputs: [{ address: 'addr3', value: 100 }]
          }
        ]
      };

      // This should fail because the second transaction tries to spend an already spent output
      await expect(processBlock(block2)).rejects.toThrow();
    });

    test('should handle spending non-existent outputs', async () => {
      const block1: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [{ txId: 'nonexistent', index: 0 }],
          outputs: [{ address: 'addr1', value: 100 }]
        }]
      };

      // This should fail because the input doesn't exist
      await expect(processBlock(block1)).rejects.toThrow();
    });

    test('should handle zero-value transactions', async () => {
      const block1: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 0 }]
        }]
      };

      await processBlock(block1);
      expect(await getAddressBalance('addr1')).toBe(0);
    });

    test('should handle large number of addresses', async () => {
      const outputs = [];
      for (let i = 0; i < 100; i++) {
        outputs.push({ address: `addr${i}`, value: 1 });
      }

      const block1: Block = {
        id: calculateBlockId(1, ['tx1']),
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: outputs
        }]
      };

      await processBlock(block1);

      // Verify all addresses have correct balance
      for (let i = 0; i < 100; i++) {
        expect(await getAddressBalance(`addr${i}`)).toBe(1);
      }
    });
  });

  describe('Performance and Stress Tests', () => {
    test('should handle rapid sequential blocks', async () => {
      const startTime = Date.now();
      
      // Create 50 blocks rapidly
      for (let i = 1; i <= 50; i++) {
        const block: Block = {
          id: calculateBlockId(i, [`tx${i}`]),
          height: i,
          transactions: [{
            id: `tx${i}`,
            inputs: i === 1 ? [] : [{ txId: `tx${i-1}`, index: 0 }],
            outputs: [{ address: `addr${i}`, value: 100 }]
          }]
        };

        await processBlock(block);
      }

      const endTime = Date.now();
      const duration = endTime - startTime;

      expect(await getCurrentHeight()).toBe(50);
      expect(duration).toBeLessThan(10000); // Should complete within 10 seconds
    });

    test('should handle rollback of many blocks', async () => {
      // Create 20 blocks
      for (let i = 1; i <= 20; i++) {
        const block: Block = {
          id: calculateBlockId(i, [`tx${i}`]),
          height: i,
          transactions: [{
            id: `tx${i}`,
            inputs: i === 1 ? [] : [{ txId: `tx${i-1}`, index: 0 }],
            outputs: [{ address: `addr${i}`, value: 100 }]
          }]
        };

        await processBlock(block);
      }

      expect(await getCurrentHeight()).toBe(20);

      // Rollback to height 5
      const startTime = Date.now();
      await rollbackToHeight(5);
      const endTime = Date.now();
      const duration = endTime - startTime;

      expect(await getCurrentHeight()).toBe(5);
      expect(duration).toBeLessThan(5000); // Should complete within 5 seconds
    });
  });
});
