import { Request, Response } from 'express';
import { InvoiceModel } from '../models/Invoice';
import { CustomerModel } from '../models/Customer';
import { CompanySettingsModel } from '../models/CompanySettings';
import { AuditLogModel } from '../models/AuditLog';
import { PaymentModel } from '../models/Payment';
import { QuotationModel } from '../models/Quotation';
import { AuthRequest } from '../middleware/auth';
import { getNextDocumentNumber, peekNextDocumentNumber, syncCounterIfHigher } from '../services/counterService';
import { generateInvoiceHtml, renderPdfBuffer } from '../services/pdfService';
import {
  calculateLineItem,
  calculateDocumentTotals,
  validateOrderInvoiceDates,
  getFinancialYear,
  SignatoryMode
} from '../shared';

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseSignatoryMode(value: any): SignatoryMode | undefined {
  if (value === 'none' || value === 'badge' || value === 'signature') {
    return value;
  }
  return undefined;
}

function resolvePdfSignatoryOptions(
  query: any,
  savedMode?: string
): { withStamp: boolean; withSignature: boolean } {
  const queryMode = parseSignatoryMode(query?.signatoryMode || query?.mode);
  if (queryMode) {
    return {
      withStamp: queryMode !== 'none',
      withSignature: queryMode === 'signature'
    };
  }

  const stampParamExplicitFalse =
    query?.withStamp === 'false' ||
    query?.stamp === 'false' ||
    query?.noStamp === 'true' ||
    query?.noSeal === 'true';
  const sigParamExplicitTrue = query?.withSignature === 'true' || query?.signature === 'true';
  const sigParamExplicitFalse = query?.withSignature === 'false' || query?.signature === 'false';

  if (stampParamExplicitFalse || sigParamExplicitTrue || sigParamExplicitFalse) {
    return {
      withStamp: !stampParamExplicitFalse,
      withSignature: sigParamExplicitTrue
    };
  }

  const effectiveMode: SignatoryMode = parseSignatoryMode(savedMode) || 'badge';
  return {
    withStamp: effectiveMode !== 'none',
    withSignature: effectiveMode === 'signature'
  };
}

export async function checkInvoiceNumberAvailable(req: Request, res: Response): Promise<void> {
  try {
    const { number, excludeId } = req.query;
    if (!number || typeof number !== 'string' || !number.trim()) {
      res.status(400).json({ success: false, message: 'Invoice number query parameter is required.' });
      return;
    }

    const trimmed = number.trim();
    const filter: any = {
      invoiceNumber: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, 'i') },
      'isdelete.status': { $ne: true }
    };
    if (excludeId && typeof excludeId === 'string' && excludeId.match(/^[0-9a-fA-F]{24}$/)) {
      filter._id = { $ne: excludeId };
    }

    const existing = await InvoiceModel.findOne(filter);
    if (existing) {
      res.json({
        success: true,
        available: false,
        message: `Invoice number "${trimmed}" is already in use by an active invoice.`
      });
      return;
    }

    res.json({
      success: true,
      available: true,
      message: `Invoice number "${trimmed}" is available.`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function listInvoices(req: Request, res: Response): Promise<void> {
  try {
    const {
      search,
      type,
      status,
      paymentStatus,
      financialYear,
      customerId,
      trash,
      isDeleted,
      page = 1,
      limit = 50
    } = req.query;

    const filter: any = {};

    if (trash === 'true' || isDeleted === 'true') {
      filter['isdelete.status'] = true;
    } else {
      filter['isdelete.status'] = { $ne: true };
    }

    if (type) filter.invoiceType = type;
    if (status) filter.status = status;
    if (paymentStatus) filter.paymentStatus = paymentStatus;
    if (financialYear) filter.financialYear = financialYear;
    if (customerId) filter['customer.id'] = customerId;

    if (search && typeof search === 'string' && search.trim()) {
      const q = search.trim();
      filter.$or = [
        { invoiceNumber: { $regex: q, $options: 'i' } },
        { 'customer.name': { $regex: q, $options: 'i' } },
        { vehicleNumber: { $regex: q, $options: 'i' } },
        { purchaseOrderNumber: { $regex: q, $options: 'i' } }
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [invoices, total] = await Promise.all([
      InvoiceModel.find(filter).sort({ invoiceDate: -1, createdAt: -1 }).skip(skip).limit(Number(limit)),
      InvoiceModel.countDocuments(filter)
    ]);

    res.json({
      success: true,
      invoices,
      total,
      page: Number(page),
      pages: Math.ceil(total / Number(limit))
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function getInvoice(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const invoice = await InvoiceModel.findById(id);
    if (!invoice) {
      res.status(404).json({ success: false, message: 'Invoice not found.' });
      return;
    }
    res.json({ success: true, invoice });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function calculateInvoice(req: Request, res: Response): Promise<void> {
  try {
    const { lineItems, customerStateCode } = req.body;
    const isInterState = Boolean(customerStateCode && customerStateCode !== '32');

    const calculatedItems = (lineItems || []).map((item: any, idx: number) =>
      calculateLineItem({
        slNo: idx + 1,
        description: item.description,
        hsnSac: item.hsnSac || '998714',
        quantity: Number(item.quantity) || 1,
        unit: item.unit || 'Nos',
        rate: Number(item.rate) || 0, // BEFORE GST
        discountType: item.discountType || 'fixed',
        discountValue: Number(item.discountValue) || 0,
        gstRate: item.gstRate !== undefined && item.gstRate !== null && !isNaN(Number(item.gstRate)) ? Number(item.gstRate) : 18,
        isInterState
      })
    );

    const totals = calculateDocumentTotals(calculatedItems);
    res.json({ success: true, lineItems: calculatedItems, totals });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function createInvoiceDraft(req: AuthRequest, res: Response): Promise<void> {
  try {
    const {
      invoiceNumber: customInvoiceNumber,
      invoiceType,
      invoiceDate,
      orderDate,
      vehicleNumber,
      purchaseOrderNumber,
      customer,
      hsnCode,
      lineItems,
      notes,
      paymentTerms,
      signatoryMode
    } = req.body;

    // Validate dates if orderDate provided
    if (orderDate && invoiceDate) {
      const dateCheck = validateOrderInvoiceDates(orderDate, invoiceDate);
      if (!dateCheck.valid) {
        res.status(400).json({ success: false, message: dateCheck.error });
        return;
      }
    }

    const isInterState = Boolean(customer?.stateCode && customer.stateCode !== '32');

    const calculatedItems = (lineItems || []).map((item: any, idx: number) =>
      calculateLineItem({
        slNo: idx + 1,
        description: item.description,
        hsnSac: item.hsnSac || hsnCode || '998714',
        quantity: Number(item.quantity) || 1,
        unit: item.unit || 'Nos',
        rate: Number(item.rate) || 0, // BEFORE GST
        discountType: item.discountType || 'fixed',
        discountValue: Number(item.discountValue) || 0,
        gstRate: item.gstRate !== undefined && item.gstRate !== null && !isNaN(Number(item.gstRate)) ? Number(item.gstRate) : 18,
        isInterState
      })
    );

    const totals = calculateDocumentTotals(calculatedItems);
    const fy = getFinancialYear(invoiceDate || new Date());

    let invoiceNumber: string;

    if (customInvoiceNumber && typeof customInvoiceNumber === 'string' && customInvoiceNumber.trim()) {
      const candidateNumber = customInvoiceNumber.trim();
      const activeExisting = await InvoiceModel.findOne({
        invoiceNumber: { $regex: new RegExp(`^${escapeRegex(candidateNumber)}$`, 'i') },
        'isdelete.status': { $ne: true }
      });
      if (activeExisting) {
        res.status(400).json({
          success: false,
          message: `Invoice number "${candidateNumber}" is already in use by an active invoice.`
        });
        return;
      }
      invoiceNumber = candidateNumber;
      await syncCounterIfHigher('invoice', invoiceNumber, invoiceDate);
    } else {
      // Generate a temporary draft number or peek next sequence
      const nextNum = await peekNextDocumentNumber('invoice', invoiceDate);
      invoiceNumber = `DRAFT-${nextNum}`;
      let draftSuffix = 1;
      while (await InvoiceModel.exists({ invoiceNumber })) {
        invoiceNumber = `DRAFT-${nextNum}-${draftSuffix++}`;
      }
    }

    const settings = await CompanySettingsModel.findOne();

    const invoice = await InvoiceModel.create({
      invoiceType: invoiceType || 'vehicle',
      invoiceNumber,
      financialYear: fy.full,
      invoiceDate: invoiceDate || new Date().toISOString().split('T')[0],
      orderDate,
      vehicleNumber: vehicleNumber?.trim().toUpperCase(),
      purchaseOrderNumber: purchaseOrderNumber?.trim(),
      customer,
      hsnCode: hsnCode || '998714',
      lineItems: calculatedItems,
      subtotalTaxable: totals.subtotalTaxable,
      totalCgst: totals.totalCgst,
      totalSgst: totals.totalSgst,
      totalIgst: totals.totalIgst,
      totalGst: totals.totalGst,
      roundOff: totals.roundOff,
      totalAmount: totals.totalAmount,
      amountInWords: totals.amountInWords,
      status: 'draft',
      paymentStatus: 'unpaid',
      amountPaid: 0,
      balanceDue: totals.totalAmount,
      bankDetails: settings?.bankDetails || {
        bankName: 'IndusInd Bank',
        branch: 'Poojappura, Trivandrum Branch',
        accountNumber: '259447138617',
        ifscCode: 'INDB0001480',
        gpay: '9447138617'
      },
      notes,
      paymentTerms: paymentTerms || 'Immediate upon invoice submission',
      signatoryMode: parseSignatoryMode(signatoryMode) || 'badge'
    });

    res.status(201).json({ success: true, invoice });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function issueInvoice(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const invoice = await InvoiceModel.findById(id);
    if (!invoice) {
      res.status(404).json({ success: false, message: 'Invoice not found.' });
      return;
    }

    if (invoice.status === 'issued') {
      res.status(400).json({ success: false, message: 'Invoice is already issued.' });
      return;
    }

    // Date validation
    if (invoice.orderDate && invoice.invoiceDate) {
      const dateCheck = validateOrderInvoiceDates(invoice.orderDate, invoice.invoiceDate);
      if (!dateCheck.valid) {
        res.status(400).json({ success: false, message: dateCheck.error });
        return;
      }
    }

    // Determine official invoice number
    const { invoiceNumber: customInvoiceNumber } = req.body;
    let documentNumber = '';
    let financialYear = invoice.financialYear;

    if (customInvoiceNumber && typeof customInvoiceNumber === 'string' && customInvoiceNumber.trim()) {
      const candidateNumber = customInvoiceNumber.trim();
      const activeExisting = await InvoiceModel.findOne({
        invoiceNumber: { $regex: new RegExp(`^${escapeRegex(candidateNumber)}$`, 'i') },
        _id: { $ne: invoice._id },
        'isdelete.status': { $ne: true }
      });
      if (activeExisting) {
        res.status(400).json({
          success: false,
          message: `Invoice number "${candidateNumber}" is already in use by an active invoice.`
        });
        return;
      }
      documentNumber = candidateNumber;
      await syncCounterIfHigher('invoice', documentNumber, invoice.invoiceDate);
    } else if (invoice.invoiceNumber && !invoice.invoiceNumber.startsWith('DRAFT-')) {
      const activeExisting = await InvoiceModel.findOne({
        invoiceNumber: { $regex: new RegExp(`^${escapeRegex(invoice.invoiceNumber)}$`, 'i') },
        _id: { $ne: invoice._id },
        'isdelete.status': { $ne: true }
      });
      if (activeExisting) {
        res.status(400).json({
          success: false,
          message: `Invoice number "${invoice.invoiceNumber}" is already in use by an active invoice.`
        });
        return;
      }
      documentNumber = invoice.invoiceNumber;
      await syncCounterIfHigher('invoice', documentNumber, invoice.invoiceDate);
    } else {
      const nextDoc = await getNextDocumentNumber('invoice', invoice.invoiceDate);
      documentNumber = nextDoc.documentNumber;
      financialYear = nextDoc.financialYear;
    }

    // Recalculate and verify totals
    const isInterState = Boolean(invoice.customer.stateCode && invoice.customer.stateCode !== '32');
    const calculatedItems = invoice.lineItems.map((item, idx) =>
      calculateLineItem({
        slNo: idx + 1,
        description: item.description,
        hsnSac: item.hsnSac || invoice.hsnCode || '998714',
        quantity: item.quantity,
        unit: item.unit,
        rate: item.rate, // BEFORE GST
        discountType: item.discountType,
        discountValue: item.discountValue,
        gstRate: item.gstRate,
        isInterState
      })
    );
    const totals = calculateDocumentTotals(calculatedItems);

    invoice.invoiceNumber = documentNumber;
    invoice.financialYear = financialYear;
    invoice.lineItems = calculatedItems;
    invoice.subtotalTaxable = totals.subtotalTaxable;
    invoice.totalCgst = totals.totalCgst;
    invoice.totalSgst = totals.totalSgst;
    invoice.totalIgst = totals.totalIgst;
    invoice.totalGst = totals.totalGst;
    invoice.totalAmount = totals.totalAmount;
    invoice.amountInWords = totals.amountInWords;
    invoice.balanceDue = totals.totalAmount - (invoice.amountPaid || 0);
    invoice.status = 'issued';
    invoice.issuedAt = new Date();
    invoice.issuedBy = req.user?.name || 'Admin';

    await invoice.save();

    // Update customer stats and vehicle/PO record
    if (invoice.customer.id) {
      const customer = await CustomerModel.findById(invoice.customer.id);
      if (customer) {
        customer.totalInvoiced = (customer.totalInvoiced || 0) + invoice.totalAmount;
        customer.outstandingBalance =
          (customer.outstandingBalance || 0) + invoice.balanceDue;

        if (invoice.vehicleNumber && !customer.vehicleNumbers.includes(invoice.vehicleNumber)) {
          customer.vehicleNumbers.push(invoice.vehicleNumber);
        }
        if (
          invoice.purchaseOrderNumber &&
          !customer.purchaseOrders.includes(invoice.purchaseOrderNumber)
        ) {
          customer.purchaseOrders.push(invoice.purchaseOrderNumber);
        }
        await customer.save();
      }
    }

    // Log Audit
    await AuditLogModel.create({
      action: 'ISSUE_INVOICE',
      resource: 'Invoice',
      resourceId: invoice._id.toString(),
      details: {
        invoiceNumber: invoice.invoiceNumber,
        totalAmount: invoice.totalAmount,
        customerName: invoice.customer.name
      },
      performedBy: req.user?.name || 'Admin'
    });

    res.json({ success: true, invoice });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateInvoice(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const invoice = await InvoiceModel.findById(id);
    if (!invoice) {
      res.status(404).json({ success: false, message: 'Invoice not found.' });
      return;
    }

    const {
      invoiceNumber: newInvoiceNumber,
      invoiceType,
      invoiceDate,
      orderDate,
      vehicleNumber,
      purchaseOrderNumber,
      customer,
      hsnCode,
      lineItems,
      notes,
      paymentTerms,
      signatoryMode
    } = req.body;

    // Validate and update invoice number if provided
    if (newInvoiceNumber && typeof newInvoiceNumber === 'string' && newInvoiceNumber.trim()) {
      const trimmed = newInvoiceNumber.trim();
      if (trimmed !== invoice.invoiceNumber) {
        const activeExisting = await InvoiceModel.findOne({
          invoiceNumber: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, 'i') },
          _id: { $ne: invoice._id },
          'isdelete.status': { $ne: true }
        });
        if (activeExisting) {
          res.status(400).json({
            success: false,
            message: `Invoice number "${trimmed}" is already in use by an active invoice.`
          });
          return;
        }

        const oldNum = invoice.invoiceNumber;
        invoice.invoiceNumber = trimmed;
        if (!invoice.previousInvoiceNumbers) {
          invoice.previousInvoiceNumbers = [];
        }
        if (oldNum && !invoice.previousInvoiceNumbers.includes(oldNum)) {
          invoice.previousInvoiceNumbers.push(oldNum);
        }
        await syncCounterIfHigher('invoice', trimmed, invoice.invoiceDate);

        // Keep payments and converted quotations synchronized
        await PaymentModel.updateMany(
          { invoiceId: invoice._id },
          { $set: { invoiceNumber: trimmed } }
        );
        await QuotationModel.updateMany(
          { convertedInvoiceId: invoice._id.toString() },
          { $set: { convertedInvoiceNumber: trimmed } }
        );

        await AuditLogModel.create({
          action: 'UPDATE_INVOICE_NUMBER',
          resource: 'Invoice',
          resourceId: invoice._id.toString(),
          details: {
            field: 'invoiceNumber',
            oldValue: oldNum,
            newValue: trimmed,
            oldInvoiceNumber: oldNum,
            newInvoiceNumber: trimmed,
            previousInvoiceNumbers: invoice.previousInvoiceNumbers,
            customerName: invoice.customer?.name,
            timestamp: new Date(),
            reason: 'Invoice number reallocated/edited'
          },
          performedBy: req.user?.name || 'Admin'
        });
      }
    }

    if (orderDate && invoiceDate) {
      const dateCheck = validateOrderInvoiceDates(orderDate, invoiceDate);
      if (!dateCheck.valid) {
        res.status(400).json({ success: false, message: dateCheck.error });
        return;
      }
    }

    const isInterState = Boolean(customer?.stateCode && customer.stateCode !== '32');
    const calculatedItems = (lineItems || invoice.lineItems).map((item: any, idx: number) =>
      calculateLineItem({
        slNo: idx + 1,
        description: item.description,
        hsnSac: item.hsnSac || hsnCode || '998714',
        quantity: Number(item.quantity) || 1,
        unit: item.unit || 'Nos',
        rate: Number(item.rate) || 0, // BEFORE GST
        discountType: item.discountType || 'fixed',
        discountValue: Number(item.discountValue) || 0,
        gstRate: item.gstRate !== undefined && item.gstRate !== null && !isNaN(Number(item.gstRate)) ? Number(item.gstRate) : 18,
        isInterState
      })
    );

    const totals = calculateDocumentTotals(calculatedItems);

    const prevTotal = invoice.totalAmount || 0;
    const prevBalance = invoice.balanceDue || 0;

    if (invoiceType) invoice.invoiceType = invoiceType;
    if (invoiceDate) invoice.invoiceDate = invoiceDate;
    if (orderDate !== undefined) invoice.orderDate = orderDate;
    if (vehicleNumber !== undefined) invoice.vehicleNumber = vehicleNumber.trim().toUpperCase();
    if (purchaseOrderNumber !== undefined) invoice.purchaseOrderNumber = purchaseOrderNumber.trim();
    if (customer) invoice.customer = customer;
    if (hsnCode) invoice.hsnCode = hsnCode;
    invoice.lineItems = calculatedItems;
    invoice.subtotalTaxable = totals.subtotalTaxable;
    invoice.totalCgst = totals.totalCgst;
    invoice.totalSgst = totals.totalSgst;
    invoice.totalIgst = totals.totalIgst;
    invoice.totalGst = totals.totalGst;
    invoice.totalAmount = totals.totalAmount;
    invoice.amountInWords = totals.amountInWords;
    invoice.balanceDue = totals.totalAmount - (invoice.amountPaid || 0);
    if (notes !== undefined) invoice.notes = notes;
    if (paymentTerms !== undefined) invoice.paymentTerms = paymentTerms;
    const parsedSignatoryMode = parseSignatoryMode(signatoryMode);
    if (parsedSignatoryMode) invoice.signatoryMode = parsedSignatoryMode;

    await invoice.save();

    // If an issued invoice had its totals updated, keep customer balances consistent
    if (invoice.status === 'issued' && invoice.customer?.id) {
      const diffTotal = invoice.totalAmount - prevTotal;
      const diffBalance = invoice.balanceDue - prevBalance;
      if (diffTotal !== 0 || diffBalance !== 0) {
        await CustomerModel.findByIdAndUpdate(invoice.customer.id, {
          $inc: { totalInvoiced: diffTotal, outstandingBalance: diffBalance }
        });
      }
    }

    res.json({ success: true, invoice });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function previewInvoiceHtml(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const autoPrint = req.query.autoPrint === 'true' || req.query.print === 'true';
    const invoice = await InvoiceModel.findById(id);
    if (!invoice) {
      res.status(404).send('Invoice not found');
      return;
    }
    const { withStamp, withSignature } = resolvePdfSignatoryOptions(req.query, invoice.signatoryMode);
    const settings = (await CompanySettingsModel.findOne()) || (new CompanySettingsModel() as any);
    const html = generateInvoiceHtml(invoice, settings, { withStamp, withSignature, autoPrint });
    res.setHeader('Content-Type', 'text/html');
    res.send(html);
  } catch (error: any) {
    res.status(500).send(error.message);
  }
}

export async function downloadInvoicePdf(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const autoPrint = req.query.autoPrint === 'true' || req.query.print === 'true';
    const invoice = await InvoiceModel.findById(id);
    if (!invoice) {
      res.status(404).json({ success: false, message: 'Invoice not found.' });
      return;
    }
    const { withStamp, withSignature } = resolvePdfSignatoryOptions(req.query, invoice.signatoryMode);
    const settings = (await CompanySettingsModel.findOne()) || (new CompanySettingsModel() as any);
    const html = generateInvoiceHtml(invoice, settings, { withStamp, withSignature, autoPrint });
    const pdfBuffer = await renderPdfBuffer(html);

    const safeNumber = invoice.invoiceNumber.replace(/[\/\\]/g, '-');
    const suffix = !withStamp && !withSignature ? '-no-seal' : withSignature ? '-with-signature' : '';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Invoice-${safeNumber}${suffix}.pdf"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.send(pdfBuffer);
  } catch (error: any) {
    console.error('PDF Generation Error:', error);
    try {
      const invoice = await InvoiceModel.findById(req.params.id);
      if (invoice) {
        const settings = (await CompanySettingsModel.findOne()) || (new CompanySettingsModel() as any);
        const { withStamp, withSignature } = resolvePdfSignatoryOptions(req.query, invoice.signatoryMode);
        const html = generateInvoiceHtml(invoice, settings, { withStamp, withSignature, autoPrint: true });
        res.setHeader('Content-Type', 'text/html');
        res.send(html);
        return;
      }
    } catch (fallbackErr) {}
    res.status(500).json({ success: false, message: 'Failed to generate PDF.' });
  }
}

export async function deleteInvoice(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const invoice = await InvoiceModel.findById(id);
    if (!invoice) {
      res.status(404).json({ success: false, message: 'Invoice not found.' });
      return;
    }

    invoice.isdelete = {
      status: true,
      datetime: new Date()
    };
    await invoice.save();

    await AuditLogModel.create({
      action: 'DELETE_INVOICE',
      resource: 'Invoice',
      resourceId: invoice._id.toString(),
      details: {
        invoiceNumber: invoice.invoiceNumber,
        customerName: invoice.customer.name,
        softDeleted: true
      },
      performedBy: req.user?.name || 'Admin'
    });

    res.json({ success: true, message: 'Invoice soft-deleted successfully.', invoice });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function restoreInvoice(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const invoice = await InvoiceModel.findById(id);
    if (!invoice) {
      res.status(404).json({ success: false, message: 'Invoice not found.' });
      return;
    }

    // Verify that restoring won't create an active duplicate invoiceNumber
    const activeExisting = await InvoiceModel.findOne({
      invoiceNumber: { $regex: new RegExp(`^${escapeRegex(invoice.invoiceNumber)}$`, 'i') },
      _id: { $ne: invoice._id },
      'isdelete.status': { $ne: true }
    });
    if (activeExisting) {
      res.status(400).json({
        success: false,
        message: `Cannot restore: Invoice number "${invoice.invoiceNumber}" is currently in use by an active invoice. Please renumber or edit the active invoice before restoring.`
      });
      return;
    }

    invoice.isdelete = {
      status: false,
      datetime: null
    };
    await invoice.save();

    await AuditLogModel.create({
      action: 'RESTORE_INVOICE',
      resource: 'Invoice',
      resourceId: invoice._id.toString(),
      details: {
        invoiceNumber: invoice.invoiceNumber,
        customerName: invoice.customer.name
      },
      performedBy: req.user?.name || 'Admin'
    });

    res.json({ success: true, message: 'Invoice restored successfully.', invoice });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
}
