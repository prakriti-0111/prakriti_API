/**
 * Shared pieces of the purchase and sale transaction ledgers.
 *
 * The running balance of a ledger is only right when it is worked out from the
 * party's whole history. So the controllers load every invoice and payment,
 * compute the balance over all of them, and only then apply the search / date /
 * status filters and the page window. Filters and paging choose which rows are
 * shown; they never change the balance printed on a row.
 *
 * What a ledger holds (decided with the client, 23 Dec 2026):
 * - only accepted invoices. Pending, declined, on-approval and transferred
 *   entries are not money owed and are not listed.
 * - only approved payments (status "success"). A pending or failed payment is
 *   not deducted and not listed.
 * - each payment once. A payment that needed approval is stored as the request
 *   plus the "accepted" row written over it; the superseded request is skipped,
 *   the same way the wallet and the invoice payment table skip it.
 * - a "Return" row per return, which takes the returned amount back off. The
 *   returns of one invoice never deduct more than its bill.
 */
const { Op } = require("sequelize");
const { formatDateTime, displayAmount } = require("@helpers/helper");

const ledgerRowKey = {
  invoice: (id) => `inv:${id}`,
  payment: (id) => `pay:${id}`,
  return: (invoiceId, n) => `ret:${invoiceId}:${n}`,
};

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Which rows pass the search / date / status filters.
 *
 * `ledgerConditions` selects the whole ledger, `conditions` is the same plus the
 * filters. Returns null when no filter is set (every row is visible), otherwise
 * a Set of row keys.
 */
const getVisibleLedgerKeys = async ({
  InvoiceModel,
  PaymentModel,
  conditions,
  ledgerConditions,
  paymentWhere,
}) => {
  const isFiltered = Reflect.ownKeys(conditions).some(
    (key) => !(key in ledgerConditions) || conditions[key] != ledgerConditions[key],
  );
  if (!isFiltered) return null;

  const invoices = await InvoiceModel.findAll({
    attributes: ["id"],
    include: [
      {
        model: PaymentModel,
        as: "payments",
        attributes: ["id"],
        required: false,
        where: paymentWhere,
      },
    ],
    where: conditions,
  });

  const keys = new Set();
  invoices.forEach((invoice) => {
    keys.add(ledgerRowKey.invoice(invoice.id));
    invoice.payments.forEach((pay) => keys.add(ledgerRowKey.payment(pay.id)));
  });
  return keys;
};

/**
 * Turns the full passbook (newest first, balance already on every row) into
 * what the caller shows: filtered rows, numbered oldest = 1, one page of them.
 * Leave `limit` out to get every row (the PDF does).
 */
const finalizeLedger = (
  passbook,
  { visibleKeys, typeFilter, offset, limit } = {},
) => {
  let rows = passbook;
  // a Return row is shown whenever its invoice is
  if (visibleKeys) {
    rows = rows.filter(
      (row) => visibleKeys.has(row.row_key) || visibleKeys.has(row.parent_key),
    );
  }
  if (typeFilter) {
    rows = rows.filter((row) => row.type.toLowerCase() == typeFilter);
  }

  const total = rows.length;
  rows = rows.map(({ row_key, parent_key, ...row }, i) => ({
    ...row,
    sl_no: total - i,
  }));

  if (limit) {
    const start = offset || 0;
    rows = rows.slice(start, start + limit);
  }
  return { items: rows, total };
};

/**
 * The returns to show under each invoice: Map of invoice id -> [{ date, amount, notes }].
 *
 * The amount that counts is the invoice's own `return_amount` - it is what the
 * invoice's due was reduced by. The return records supply the dates and the
 * split: when they add up to that amount there is one entry per return,
 * otherwise a single entry for the whole amount. Either way the entries of one
 * invoice are capped at its bill, so a return never takes it below zero.
 *
 * `kind` is "sale" or "purchase". A purchase made from a sale has its returns
 * recorded against that sale, so those are read as well.
 */
const getInvoiceReturnEntries = async ({ ReturnModel, invoices, kind }) => {
  const entriesByInvoice = new Map();
  const returned = invoices.filter((inv) => parseFloat(inv.return_amount) > 0);
  if (!returned.length) return entriesByInvoice;

  const ids = returned.map((inv) => inv.id);
  const or = [{ table_type: kind == "sale" ? "sales" : "purchases", table_id: ids }];
  const invoiceIdBySaleId = new Map();
  if (kind == "purchase") {
    returned.forEach((inv) => {
      if (inv.sale_id) invoiceIdBySaleId.set(inv.sale_id, inv.id);
    });
    if (invoiceIdBySaleId.size) {
      or.push({ table_type: "sales", table_id: [...invoiceIdBySaleId.keys()] });
    }
  }

  const records = await ReturnModel.findAll({
    attributes: [
      "id",
      "table_id",
      "table_type",
      "status",
      "product_amount",
      "return_date",
      "declined_at",
      "cancelled_at",
      "notes",
    ],
    where: { [Op.or]: or },
    order: [
      ["return_date", "ASC"],
      ["id", "ASC"],
    ],
  });

  const recordsByInvoice = new Map();
  records.forEach((record) => {
    const viaSale = kind == "purchase" && record.table_type == "sales";
    const invoiceId = viaSale
      ? invoiceIdBySaleId.get(record.table_id)
      : record.table_id;
    if (!recordsByInvoice.has(invoiceId)) recordsByInvoice.set(invoiceId, []);
    recordsByInvoice.get(invoiceId).push(record);
  });

  returned.forEach((invoice) => {
    const stored = parseFloat(invoice.return_amount);
    const all = recordsByInvoice.get(invoice.id) || [];
    const live = all.filter(
      (record) =>
        !record.declined_at &&
        !record.cancelled_at &&
        !["declined", "cancelled"].includes(record.status) &&
        parseFloat(record.product_amount) > 0,
    );
    const liveTotal = live.reduce(
      (sum, record) => sum + parseFloat(record.product_amount),
      0,
    );

    let entries;
    if (live.length && Math.abs(liveTotal - stored) < 0.01) {
      entries = live.map((record) => ({
        date: record.return_date || invoice.invoice_date,
        amount: parseFloat(record.product_amount),
        notes: record.notes,
      }));
    } else {
      const dates = all.map((record) => record.return_date).filter(Boolean);
      entries = [
        {
          date: dates.length ? dates[dates.length - 1] : invoice.invoice_date,
          amount: stored,
          notes: null,
        },
      ];
    }

    let room = parseFloat(invoice.bill_amount) || 0;
    entries = entries
      .map((entry) => {
        const amount = round2(Math.min(entry.amount, room));
        room = round2(room - amount);
        return { ...entry, amount };
      })
      .filter((entry) => entry.amount > 0);

    if (entries.length) entriesByInvoice.set(invoice.id, entries);
  });

  return entriesByInvoice;
};

/**
 * Ledger rows for one invoice's returns. `nextIndex` hands out the build-order
 * index the ledger sorts ties on.
 */
const buildReturnRows = (invoice, entries, nextIndex) =>
  (entries || []).map((entry, n) => ({
    index: nextIndex(),
    id: invoice.id,
    row_key: ledgerRowKey.return(invoice.id, n),
    parent_key: ledgerRowKey.invoice(invoice.id),
    date: formatDateTime(entry.date, 8),
    txn_date: entry.date,
    invoice_number: invoice.invoice_number,
    remarks: entry.notes || "-",
    purpose: "return",
    bill_amount: null,
    payment_amount: displayAmount(entry.amount),
    pay_amount: null,
    txn_amount: entry.amount,
    payment_mode: "-",
    type: "Return",
    txn_type: "return",
    is_approved: 1,
    approve_status: "Returned",
    is_advance: 0,
  }));

module.exports = {
  ledgerRowKey,
  getVisibleLedgerKeys,
  finalizeLedger,
  getInvoiceReturnEntries,
  buildReturnRows,
};
