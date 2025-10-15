import Fastify from 'fastify';
import { Pool } from 'pg';
import { randomUUID, createHash } from 'crypto';

// TypeScript types for the blockchain schema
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

const fastify = Fastify({ logger: true });
let pool: Pool;

// Utility functions
function calculateBlockId(height: number, transactionIds: string[]): string {
  const combined = height.toString() + transactionIds.join('');
  return createHash('sha256').update(combined).digest('hex');
}

async function getCurrentHeight(): Promise<number> {
  const result = await pool.query('SELECT COALESCE(MAX(height), 0) as height FROM blocks');
  return parseInt(result.rows[0].height);
}

async function getAddressBalance(address: string): Promise<number> {
  const result = await pool.query(
    'SELECT COALESCE(balance, 0) as balance FROM address_balances WHERE address = $1',
    [address]
  );
  return result.rows.length > 0 ? parseFloat(result.rows[0].balance) : 0;
}

// Database schema creation
async function createTables() {
  // Blocks table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS blocks (
      id TEXT PRIMARY KEY,
      height INTEGER UNIQUE NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Transactions table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      block_id TEXT REFERENCES blocks(id) ON DELETE CASCADE,
      block_height INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Transaction outputs table
  await pool.query(`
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

  // Address balances table (for quick lookups)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS address_balances (
      address TEXT PRIMARY KEY,
      balance NUMERIC DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Indexes for performance
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_transaction_outputs_address ON transaction_outputs(address);
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_transaction_outputs_spent ON transaction_outputs(is_spent);
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_blocks_height ON blocks(height);
  `);
}

// API Endpoints
fastify.get('/', async (request, reply) => {
  return { hello: 'world' };
});

// POST /blocks endpoint
fastify.post('/blocks', async (request, reply) => {
  try {
    const blockData = request.body as Omit<Block, 'id'>;
    
    // Validation 1: Check height is exactly one unit higher than current height
    const currentHeight = await getCurrentHeight();
    const expectedHeight = currentHeight + 1;
    
    if (blockData.height !== expectedHeight) {
      return reply.status(400).send({
        error: 'Invalid block height',
        expected: expectedHeight,
        received: blockData.height
      });
    }

    // Validation 2: Check that sum of inputs equals sum of outputs for each transaction
    // Note: Coinbase transactions (with no inputs) are allowed and create new coins
    for (const tx of blockData.transactions) {
      const inputSum = await calculateInputSum(tx.inputs);
      const outputSum = tx.outputs.reduce((sum, output) => sum + output.value, 0);
      
      // For coinbase transactions (no inputs), we allow any output sum
      // For regular transactions, input sum must equal output sum
      if (tx.inputs.length > 0 && inputSum !== outputSum) {
        return reply.status(400).send({
          error: 'Transaction input/output sum mismatch',
          transactionId: tx.id,
          inputSum,
          outputSum
        });
      }
    }

    // Calculate block ID dynamically
    const transactionIds = blockData.transactions.map(tx => tx.id);
    const blockId = calculateBlockId(blockData.height, transactionIds);
    
    // Create the complete block with calculated ID
    const block: Block = {
      id: blockId,
      height: blockData.height,
      transactions: blockData.transactions
    };

    // Process the block
    await processBlock(block);
    
    return reply.status(200).send({ 
      success: true, 
      height: block.height,
      blockId: block.id 
    });
  } catch (error) {
    fastify.log.error(error);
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
    fastify.log.error(error);
    return reply.status(500).send({ error: 'Internal server error' });
  }
});

// POST /rollback?height=number endpoint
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
    fastify.log.error(error);
    return reply.status(500).send({ error: 'Internal server error' });
  }
});

// Helper functions
async function calculateInputSum(inputs: Input[]): Promise<number> {
  if (inputs.length === 0) return 0; // Coinbase transaction
  
  let sum = 0;
  for (const input of inputs) {
    const result = await pool.query(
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
  const client = await pool.connect();
  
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
  // Get all unique addresses from this block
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
  
  // Recalculate balances for all affected addresses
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
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    // First, unmark all transaction outputs that were spent by transactions in blocks after the rollback height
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
    
    // Delete transaction outputs from blocks after the rollback height
    await client.query(
      `DELETE FROM transaction_outputs 
       WHERE block_height > $1`,
      [height]
    );
    
    // Delete transactions from blocks after the rollback height
    await client.query(
      `DELETE FROM transactions 
       WHERE block_height > $1`,
      [height]
    );
    
    // Delete blocks after the rollback height
    await client.query(
      'DELETE FROM blocks WHERE height > $1',
      [height]
    );
    
    // Recalculate all address balances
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

// Bootstrap function
async function bootstrap() {
  console.log('Bootstrapping blockchain indexer...');
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  pool = new Pool({
    connectionString: databaseUrl
  });

  await createTables();
  console.log('Database tables created successfully');
}

// Start the server
try {
  await bootstrap();
  await fastify.listen({
    port: 3000,
    host: '0.0.0.0'
  });
  console.log('Blockchain indexer server started on port 3000');
} catch (err) {
  fastify.log.error(err);
  process.exit(1);
}