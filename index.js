const express = require('express');
const app = express();
app.use(express.json());

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'mini-api' });
});

app.get('/products', (req, res) => {
  res.json({ products: [
    { id: 1, name: 'Widget A', price: 9.99 },
    { id: 2, name: 'Widget B', price: 19.99 },
  ]});
});

app.post('/orders', (req, res) => {
  const { productId, quantity } = req.body;
  if (!productId || !quantity)
    return res.status(400).json({ error: 'productId and quantity required' });
  res.status(201).json({
    orderId: `ORD-${Date.now()}`,
    productId, quantity, status: 'created',
    consumer: req.headers['x-consumer-username'] || 'anonymous',
  });
});

app.listen(3000, () => console.log('listening on :3000'));