const express = require('express');
const path = require('path');
const app = express();

app.use(express.static(path.join(__dirname, '../client')));
app.use(express.json());

app.get('/api/maps', (req, res) => {
  res.json([]);
});

app.get('/api/maps/:id', (req, res) => {
  res.json({ schemaVersion: 1, nodes: {} });
});

app.put('/api/maps/:id', (req, res) => {
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`MindeNote server on :${PORT}`));
