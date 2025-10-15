# Blockchain Indexer API

A simple blockchain indexer that tracks address balances using the UTXO model.

## Quick Start

### Prerequisites
- Docker and Docker Compose installed

### 1. Start the Project
```bash
docker compose up -d --build
```


### 2. Verify It's Running
```bash
docker compose ps
```
You should see both `api` and `db` containers running.

##  Testing the API

### Test 1: Add First Block (Coinbase Transaction)
```bash
curl -X POST http://localhost:3000/blocks \
  -H "Content-Type: application/json" \
  -d '{
    "height": 1,
    "transactions": [{
      "id": "tx1",
      "inputs": [],
      "outputs": [{
        "address": "addr1",
        "value": 10
      }]
    }]
  }'
```


### Test 2: Check Balance
```bash
curl http://localhost:3000/balance/addr1
```


### Test 5: Rollback to Height 1
```bash
curl -X POST "http://localhost:3000/rollback?height=1"
```

##  Run Test Suite

```bash
# Run all tests
docker compose exec api bun test spec/

# Run focused tests (recommended)
docker compose exec api bun test spec/blockchain.spec.ts spec/utils.spec.ts spec/index.spec.ts
```



##  Management Commands

### Stop the Project
```bash
docker compose down
```

### Stop and Clean Database
```bash
docker compose down -v
```

### View Logs
```bash
docker compose logs api
docker compose logs db
```

### Restart
```bash
docker compose restart
```

##  API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/blocks` | Add a new block with transactions |
| GET | `/balance/:address` | Get balance for an address |
| POST | `/rollback?height=N` | Rollback to specific height |
