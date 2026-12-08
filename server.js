// Takii Express — Pix automático (Mercado Pago Orders API)
// Cria cobrança Pix por pedido e recebe a confirmação automática via webhook,
// sem precisar olhar comprovante manualmente.
//
// Endpoints:
//   POST /pix/criar-cobranca   -> cria a cobrança Pix (QR code + copia-e-cola)
//   POST /webhooks/mp          -> recebe a confirmação do Mercado Pago
//   GET  /pedidos/:ref         -> a extensão consulta aqui se já foi pago
//
// Documentação usada (Mercado Pago, Orders API + Pix, Brasil):
//   https://www.mercadopago.com.br/developers/en/docs/checkout-api-orders/payment-integration/pix
//   https://www.mercadopago.com.br/developers/en/docs/checkout-api-orders/notifications

import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import { randomUUID } from 'crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_FILE = path.join(__dirname, 'pedidos.json');

const app = express();
app.use(express.json());

const ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;
const WEBHOOK_SECRET = process.env.MP_WEBHOOK_SECRET;

if (!ACCESS_TOKEN) {
  console.warn('⚠️  MP_ACCESS_TOKEN não configurado no .env — as cobranças vão falhar até você colar o Access Token.');
}

// ─── "banco de dados" simples em arquivo (pedidos.json) ──────────────────────
// Cada pedido: { ref, cliente, produto, valor, status, orderId, ticketUrl, qrCode, criadoEm, pagoEm }
async function lerPedidos() {
  try { return JSON.parse(await fs.readFile(DB_FILE, 'utf8')); } catch { return {}; }
}
async function salvarPedidos(pedidos) {
  await fs.writeFile(DB_FILE, JSON.stringify(pedidos, null, 2));
}

// ─── POST /pix/criar-cobranca ────────────────────────────────────────────────
// Body esperado: { cliente: "nome ou telefone do cliente no WhatsApp",
//                  produto: "Certidão Pet" | "Calendário 2027" | ...,
//                  valor: 9.99,
//                  emailPagador: "email do cliente (obrigatório pela API)" }
app.post('/pix/criar-cobranca', async (req, res) => {
  const { cliente, produto, valor, emailPagador } = req.body || {};
  if (!cliente || !produto || !valor || !emailPagador) {
    return res.status(400).json({ erro: 'Faltam dados: cliente, produto, valor e emailPagador são obrigatórios.' });
  }

  const ref = `takii-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const valorFormatado = Number(valor).toFixed(2); // a API exige "9.99", não "9.9"

  try {
    const resp = await fetch('https://api.mercadopago.com/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ACCESS_TOKEN}`,
        'X-Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify({
        type: 'online',
        total_amount: valorFormatado,
        external_reference: ref,
        payer: { email: emailPagador },
        transactions: {
          payments: [{
            amount: valorFormatado,
            payment_method: { id: 'pix', type: 'bank_transfer' },
            // expiration_time no formato ISO-8601 duration — aqui 30 minutos
            expiration_time: 'PT30M',
          }],
        },
      }),
    });

    const order = await resp.json();
    if (!resp.ok) {
      console.error('[pix] erro ao criar pedido:', order);
      return res.status(resp.status).json({ erro: 'Mercado Pago recusou o pedido', detalhe: order });
    }

    const pagamento = order.transactions?.payments?.[0] || {};
    const pedidos = await lerPedidos();
    pedidos[ref] = {
      ref,
      cliente,
      produto,
      valor: valorFormatado,
      status: 'aguardando_pagamento',
      orderId: order.id,
      ticketUrl: pagamento.payment_method?.ticket_url || null,
      qrCode: pagamento.payment_method?.qr_code || null,
      qrCodeBase64: pagamento.payment_method?.qr_code_base64 || null,
      criadoEm: new Date().toISOString(),
      pagoEm: null,
    };
    await salvarPedidos(pedidos);

    res.json({
      ref,
      orderId: order.id,
      // manda esse link pro cliente no WhatsApp — ele abre e paga com Pix (QR code + copia-e-cola)
      linkPagamento: pedidos[ref].ticketUrl,
      copiaECola: pedidos[ref].qrCode,
    });
  } catch (err) {
    console.error('[pix] erro inesperado:', err);
    res.status(500).json({ erro: err.message });
  }
});

// ─── GET /pedidos/:ref — a extensão consulta aqui se já foi pago ─────────────
app.get('/pedidos/:ref', async (req, res) => {
  const pedidos = await lerPedidos();
  const pedido = pedidos[req.params.ref];
  if (!pedido) return res.status(404).json({ erro: 'pedido não encontrado' });
  res.json(pedido);
});

// ─── POST /webhooks/mp — confirmação automática do Mercado Pago ─────────────
// Valida a assinatura (x-signature) ANTES de confiar em qualquer coisa do corpo.
app.post('/webhooks/mp', async (req, res) => {
  const signature = req.headers['x-signature'] ?? '';
  const requestId = req.headers['x-request-id'] ?? '';
  const parts = Object.fromEntries(
    signature.split(',').map((p) => p.split('=').map((s) => s.trim()))
  );
  const { ts, v1 } = parts;
  const dataId = req.body?.data?.id;

  if (!ts || !v1 || !dataId || !requestId || !WEBHOOK_SECRET) {
    return res.status(400).end();
  }

  const canonical = `id:${dataId};request-id:${requestId};ts:${ts};`;
  const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(canonical).digest('hex');
  const valido = expected.length === v1.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
  if (!valido) return res.status(401).end();

  // responde rápido — processa depois
  res.status(200).end();

  queueMicrotask(async () => {
    try {
      const { type, data } = req.body;
      if (type !== 'orders' && type !== 'payment') return;

      // confere o status real na API (nunca confia só no payload do webhook)
      const url = type === 'orders'
        ? `https://api.mercadopago.com/v1/orders/${data.id}`
        : `https://api.mercadopago.com/v1/payments/${data.id}`;
      const r = await fetch(url, { headers: { Authorization: `Bearer ${ACCESS_TOKEN}` } });
      const info = await r.json();

      const ref = info.external_reference || info?.transactions?.payments?.[0]?.external_reference;
      const statusPagamento = info.status || info?.transactions?.payments?.[0]?.status;
      if (!ref) return;

      const pedidos = await lerPedidos();
      const pedido = pedidos[ref];
      if (!pedido) return;

      if (['approved', 'processed'].includes(statusPagamento) && pedido.status !== 'pago') {
        pedido.status = 'pago';
        pedido.pagoEm = new Date().toISOString();
        await salvarPedidos(pedidos);
        console.log(`[webhook] ✅ pedido ${ref} (${pedido.produto} — ${pedido.cliente}) PAGO automaticamente`);
        // 👉 próximo passo: a extensão (background.js) pode ler GET /pedidos/:ref
        //    periodicamente e, ao ver status "pago", liberar a entrega sozinha
        //    e marcar a etiqueta PAGOU FALTA ENTREGAR no WhatsApp.
      }
    } catch (e) {
      console.error('[webhook] erro ao processar:', e);
    }
  });
});

app.get('/', (_req, res) => res.send('Takii Pix backend rodando ✅'));

const PORT = process.env.PORT || 3002;
app.listen(PORT, () => console.log(`\n🔔 Takii Pix backend em http://localhost:${PORT}\n`));
