import { Router, Request, Response } from 'express';
import { prisma } from '../prisma';
import { BcvService } from '../services/bcv.service';

export const quotesRouter = Router();

interface QuoteItemInput {
  productId?: string | null;
  sku?: string | null;
  name: string;
  description?: string | null;
  unit?: string | null;
  quantity: number;
  unitPriceUsd: number;
}

function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function computeQuoteTotals(params: {
  items: QuoteItemInput[];
  bcvRate: number;
  applyIva: boolean;
  ivaRate: number;
  applyIgtf: boolean;
  igtfRate: number;
  discountPct: number;
  shippingUsd: number;
}) {
  const normalizedItems = params.items.map((it, idx) => {
    const qty = Math.max(0.01, Number(it.quantity) || 1);
    const unitPriceUsd = Math.max(0, Number(it.unitPriceUsd) || 0);
    const totalUsd = round2(qty * unitPriceUsd);
    return {
      productId: it.productId || null,
      sku: it.sku ? String(it.sku).trim() : null,
      name: String(it.name || '').trim(),
      description: it.description ? String(it.description).trim() : null,
      unit: it.unit ? String(it.unit).trim() : 'UND',
      quantity: qty,
      unitPriceUsd,
      totalUsd,
      orderIndex: idx,
    };
  });

  const subtotalUsd = round2(normalizedItems.reduce((acc, it) => acc + it.totalUsd, 0));
  const discountPct = Math.min(100, Math.max(0, Number(params.discountPct) || 0));
  const discountUsd = round2(subtotalUsd * (discountPct / 100));
  const taxableBaseUsd = round2(Math.max(0, subtotalUsd - discountUsd));
  const shippingUsd = Math.max(0, round2(Number(params.shippingUsd) || 0));
  const ivaUsd = params.applyIva ? round2(taxableBaseUsd * ((Number(params.ivaRate) || 16) / 100)) : 0;
  const preIgtfUsd = round2(taxableBaseUsd + shippingUsd + ivaUsd);
  const igtfUsd = params.applyIgtf ? round2(preIgtfUsd * ((Number(params.igtfRate) || 3) / 100)) : 0;
  const totalUsd = round2(preIgtfUsd + igtfUsd);
  const bcvRate = Math.max(0.01, Number(params.bcvRate) || 1);
  const totalBs = round2(totalUsd * bcvRate);

  return {
    normalizedItems,
    subtotalUsd,
    discountPct,
    discountUsd,
    shippingUsd,
    ivaUsd,
    igtfUsd,
    totalUsd,
    totalBs,
    bcvRate,
  };
}

async function getNextQuoteNumber(): Promise<string> {
  const last = await prisma.quote.findFirst({
    orderBy: { createdAt: 'desc' },
    select: { quoteNumber: true },
  });
  let nextNum = 1;
  if (last?.quoteNumber) {
    const match = last.quoteNumber.match(/(\d+)$/);
    if (match) nextNum = parseInt(match[1], 10) + 1;
  }
  return `PRES-${String(nextNum).padStart(4, '0')}`;
}

/**
 * GET /api/quotes/next-number
 */
quotesRouter.get('/next-number', async (_req: Request, res: Response) => {
  try {
    const nextNumber = await getNextQuoteNumber();
    res.json({ quoteNumber: nextNumber });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Error al calcular correlativo' });
  }
});

/**
 * GET /api/quotes
 */
quotesRouter.get('/', async (req: Request, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    const quotes = await prisma.quote.findMany({
      where: q
        ? {
            OR: [
              { quoteNumber: { contains: q } },
              { customerName: { contains: q } },
              { customerDoc: { contains: q } },
            ],
          }
        : undefined,
      include: { items: { orderBy: { orderIndex: 'asc' } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    res.json(quotes);
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Error al listar presupuestos' });
  }
});

/**
 * GET /api/quotes/:id
 */
quotesRouter.get('/:id', async (req: Request, res: Response) => {
  try {
    const quote = await prisma.quote.findUnique({
      where: { id: String(req.params.id) },
      include: { items: { orderBy: { orderIndex: 'asc' } } },
    });
    if (!quote) {
      res.status(404).json({ error: 'Presupuesto no encontrado' });
      return;
    }
    res.json(quote);
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Error al obtener presupuesto' });
  }
});

/**
 * POST /api/quotes
 */
quotesRouter.post('/', async (req: Request, res: Response) => {
  try {
    const {
      customerId,
      customerName,
      customerDoc,
      customerPhone,
      customerEmail,
      validityDays = 7,
      bcvRate,
      applyIva = true,
      ivaRate = 16,
      applyIgtf = false,
      igtfRate = 3,
      discountPct = 0,
      shippingUsd = 0,
      notes,
      status = 'DRAFT',
      createdBy,
      items,
    } = req.body;

    if (!customerName || !String(customerName).trim()) {
      res.status(400).json({ error: 'El nombre del cliente es obligatorio.' });
      return;
    }
    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: 'Agrega al menos un producto o ítem al presupuesto.' });
      return;
    }

    let effectiveBcv = Number(bcvRate);
    if (!effectiveBcv || effectiveBcv <= 0) {
      const rateObj = await BcvService.getCurrentRate();
      effectiveBcv = rateObj.rate;
    }

    const calc = computeQuoteTotals({
      items,
      bcvRate: effectiveBcv,
      applyIva: Boolean(applyIva),
      ivaRate: Number(ivaRate) || 16,
      applyIgtf: Boolean(applyIgtf),
      igtfRate: Number(igtfRate) || 3,
      discountPct: Number(discountPct) || 0,
      shippingUsd: Number(shippingUsd) || 0,
    });

    const days = Math.max(1, Number(validityDays) || 7);
    const validUntil = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const quoteNumber = await getNextQuoteNumber();

    const created = await prisma.quote.create({
      data: {
        quoteNumber,
        customerId: customerId || null,
        customerName: String(customerName).trim(),
        customerDoc: customerDoc ? String(customerDoc).trim() : null,
        customerPhone: customerPhone ? String(customerPhone).trim() : null,
        customerEmail: customerEmail ? String(customerEmail).trim() : null,
        validityDays: days,
        validUntil,
        bcvRate: calc.bcvRate,
        applyIva: Boolean(applyIva),
        ivaRate: Number(ivaRate) || 16,
        applyIgtf: Boolean(applyIgtf),
        igtfRate: Number(igtfRate) || 3,
        discountPct: calc.discountPct,
        shippingUsd: calc.shippingUsd,
        subtotalUsd: calc.subtotalUsd,
        discountUsd: calc.discountUsd,
        ivaUsd: calc.ivaUsd,
        igtfUsd: calc.igtfUsd,
        totalUsd: calc.totalUsd,
        totalBs: calc.totalBs,
        notes: notes ? String(notes).trim() : null,
        status: String(status || 'DRAFT'),
        createdBy: createdBy ? String(createdBy) : null,
        items: {
          create: calc.normalizedItems,
        },
      },
      include: { items: { orderBy: { orderIndex: 'asc' } } },
    });

    res.status(201).json(created);
  } catch (error: any) {
    console.error('Error creando presupuesto:', error);
    res.status(400).json({ error: error.message || 'Error al guardar presupuesto' });
  }
});

/**
 * PUT /api/quotes/:id
 */
quotesRouter.put('/:id', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const existing = await prisma.quote.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: 'Presupuesto no encontrado' });
      return;
    }

    const {
      customerId,
      customerName,
      customerDoc,
      customerPhone,
      customerEmail,
      validityDays = existing.validityDays,
      bcvRate = existing.bcvRate,
      applyIva = existing.applyIva,
      ivaRate = existing.ivaRate,
      applyIgtf = existing.applyIgtf,
      igtfRate = existing.igtfRate,
      discountPct = existing.discountPct,
      shippingUsd = existing.shippingUsd,
      notes,
      status = existing.status,
      items,
    } = req.body;

    if (!customerName || !String(customerName).trim()) {
      res.status(400).json({ error: 'El nombre del cliente es obligatorio.' });
      return;
    }
    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: 'Agrega al menos un producto o ítem al presupuesto.' });
      return;
    }

    const calc = computeQuoteTotals({
      items,
      bcvRate: Number(bcvRate) || existing.bcvRate,
      applyIva: Boolean(applyIva),
      ivaRate: Number(ivaRate) || 16,
      applyIgtf: Boolean(applyIgtf),
      igtfRate: Number(igtfRate) || 3,
      discountPct: Number(discountPct) || 0,
      shippingUsd: Number(shippingUsd) || 0,
    });

    const days = Math.max(1, Number(validityDays) || 7);
    const validUntil = new Date(existing.createdAt.getTime() + days * 24 * 60 * 60 * 1000);

    const updated = await prisma.quote.update({
      where: { id },
      data: {
        customerId: customerId || null,
        customerName: String(customerName).trim(),
        customerDoc: customerDoc ? String(customerDoc).trim() : null,
        customerPhone: customerPhone ? String(customerPhone).trim() : null,
        customerEmail: customerEmail ? String(customerEmail).trim() : null,
        validityDays: days,
        validUntil,
        bcvRate: calc.bcvRate,
        applyIva: Boolean(applyIva),
        ivaRate: Number(ivaRate) || 16,
        applyIgtf: Boolean(applyIgtf),
        igtfRate: Number(igtfRate) || 3,
        discountPct: calc.discountPct,
        shippingUsd: calc.shippingUsd,
        subtotalUsd: calc.subtotalUsd,
        discountUsd: calc.discountUsd,
        ivaUsd: calc.ivaUsd,
        igtfUsd: calc.igtfUsd,
        totalUsd: calc.totalUsd,
        totalBs: calc.totalBs,
        notes: notes !== undefined ? (notes ? String(notes).trim() : null) : existing.notes,
        status: String(status || existing.status),
        items: {
          deleteMany: {},
          create: calc.normalizedItems,
        },
      },
      include: { items: { orderBy: { orderIndex: 'asc' } } },
    });

    res.json(updated);
  } catch (error: any) {
    console.error('Error actualizando presupuesto:', error);
    res.status(400).json({ error: error.message || 'Error al actualizar presupuesto' });
  }
});

/**
 * PATCH /api/quotes/:id/status
 */
quotesRouter.patch('/:id/status', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const status = String(req.body?.status || '').toUpperCase();
    if (!['DRAFT', 'SENT', 'ACCEPTED', 'EXPIRED'].includes(status)) {
      res.status(400).json({ error: 'Estado inválido' });
      return;
    }
    const updated = await prisma.quote.update({
      where: { id },
      data: { status },
      include: { items: { orderBy: { orderIndex: 'asc' } } },
    });
    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Error al cambiar estado' });
  }
});

/**
 * DELETE /api/quotes/:id
 */
quotesRouter.delete('/:id', async (req: Request, res: Response) => {
  try {
    await prisma.quote.delete({ where: { id: String(req.params.id) } });
    res.json({ ok: true });
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Error al eliminar presupuesto' });
  }
});
