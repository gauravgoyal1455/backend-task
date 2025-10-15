import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import Fastify from 'fastify';
import { Pool } from 'pg';

// Test database setup
const TEST_DATABASE_URL = 'postgres://postgres:password@db:5432/mydatabase';
let testPool: Pool;
let app: any;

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

// Helper functions for testing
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

// Mock the main application for testing
async function createTestApp() {
  const fastify = Fastify({ logger: false });
  
  // Mock database connection
  fastify.decorate('pool', testPool);
  
  // POST /blocks endpoint
  fastify.post('/blocks', async (request, reply) => {
    try {
      const blockData = request.body as Omit<Block, 'id'>;
      
      // Validation 1: Check height
      const currentHeight = await getCurrentHeight();
      const expectedHeight = currentHeight + 1;
      
      if (blockData.height !== expectedHeight) {
        return reply.status(400).send({
          error: 'Invalid block height',
          expected: expectedHeight,
          received: blockData.height
        });
      }

      // Validation 2: Check input/output sums
      for (const tx of blockData.transactions) {
        const inputSum = await calculateInputSum(tx.inputs);
        const outputSum = tx.outputs.reduce((sum, output) => sum + output.value, 0);
        
        if (tx.inputs.length > 0 && inputSum !== outputSum) {
          return reply.status(400).send({
            error: 'Transaction input/output sum mismatch',
            transactionId: tx.id,
            inputSum,
            outputSum
          });
        }
      }

      // Calculate block ID
      const transactionIds = blockData.transactions.map(tx => tx.id);
      const blockId = calculateBlockId(blockData.height, transactionIds);
      
      const block: Block = {
        id: blockId,
        height: blockData.height,
        transactions: blockData.transactions
      };

      await processBlock(block);
      
      return reply.status(200).send({ 
        success: true, 
        height: block.height,
        blockId: block.id 
      });
    } catch (error) {
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  // GET /balance/:address endpoint
  fastify.get('/balance/:address', async (request, reply) => {
    try {
      const { address } = request.params as { address: string };
      const balance = await getAddressBalance(address);
      return reply.status(200).send({ address, balance });
    } catch (error) {
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  // POST /rollback endpoint
  fastify.post('/rollback', async (request, reply) => {
    try {
      const { height } = request.query as { height: string };
      const rollbackHeight = parseInt(height);
      
      if (isNaN(rollbackHeight) || rollbackHeight < 1) {
        return reply.status(400).send({ error: 'Invalid height parameter' });
      }

      const currentHeight = await getCurrentHeight();
      if (rollbackHeight >= currentHeight) {
        return reply.status(400).send({ 
          error: 'Rollback height must be less than current height',
          currentHeight,
          rollbackHeight
        });
      }

      await rollbackToHeight(rollbackHeight);
      
      return reply.status(200).send({ 
        success: true, 
        rolledBackTo: rollbackHeight,
        currentHeight: rollbackHeight
      });
    } catch (error) {
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  return fastify;
}

// Helper functions (simplified versions for testing)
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

describe('API Integration Tests', () => {
  beforeAll(async () => {
    // Setup test database
    testPool = new Pool({
      connectionString: TEST_DATABASE_URL
    });
    
    await createTestTables();
    await clearTestData();
    
    // Create test app
    app = await createTestApp();
    await app.ready();
  });

  afterAll(async () => {
    await clearTestData();
    await testPool.end();
    await app.close();
  });

  describe('POST /blocks', () => {
    test('should accept first block (coinbase transaction)', async () => {
      const blockData = {
        height: 1,
        transactions: [{
          id: 'tx1',
          inputs: [],
          outputs: [{ address: 'addr1', value: 10 }]
        }]
      };

      const response = await app.inject({
        method: 'POST',
        url: '/blocks',
        payload: blockData
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.height).toBe(1);
      expect(body.blockId).toBeDefined();
    });

    test('should reject invalid height', async () => {
      const blockData = {
        height: 3, // Should be 2
        transactions: [{
          id: 'tx2',
          inputs: [],
          outputs: [{ address: 'addr2', value: 5 }]
        }]
      };

      const response = await app.inject({
        method: 'POST',
        url: '/blocks',
        payload: blockData
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error).toBe('Invalid block height');
      expect(body.expected).toBe(2);
    });

    test('should accept valid transfer transaction', async () => {
      const blockData = {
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

      const response = await app.inject({
        method: 'POST',
        url: '/blocks',
        payload: blockData
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.height).toBe(2);
    });

    test('should reject transaction with input/output mismatch', async () => {
      const blockData = {
        height: 3,
        transactions: [{
          id: 'tx3',
          inputs: [{ txId: 'tx1', index: 0 }], // 10 value
          outputs: [{ address: 'addr4', value: 15 }] // 15 value - mismatch!
        }]
      };

      const response = await app.inject({
        method: 'POST',
        url: '/blocks',
        payload: blockData
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error).toBe('Transaction input/output sum mismatch');
    });
  });

  describe('GET /balance/:address', () => {
    test('should return correct balance for address', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/balance/addr1'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.address).toBe('addr1');
      expect(body.balance).toBe(0); // After spending in tx2
    });

    test('should return zero balance for new address', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/balance/newaddr'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.address).toBe('newaddr');
      expect(body.balance).toBe(0);
    });
  });

  describe('POST /rollback', () => {
    test('should rollback to specified height', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/rollback?height=1'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.success).toBe(true);
      expect(body.rolledBackTo).toBe(1);
      expect(body.currentHeight).toBe(1);
    });

    test('should reject invalid rollback height', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/rollback?height=5'
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error).toBe('Rollback height must be less than current height');
    });

    test('should reject negative rollback height', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/rollback?height=-1'
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error).toBe('Invalid height parameter');
    });
  });
});
