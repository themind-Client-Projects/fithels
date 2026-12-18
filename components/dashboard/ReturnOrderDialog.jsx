"use client";

import React from "react";
import Image from "next/image";
import { useTranslations } from "next-intl";
import { Minus, Plus, Undo2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { canReturnOrder } from "@/lib/orders/status";
import { orderLabel } from "@/lib/orders/reference";
import { formatPrice } from "@/lib/currency";
import { coverFor } from "@/lib/products/colorImages";
import { keptQuantity, refundFor, refundedIqdOf, refundedUsdOf } from "@/lib/orders/returns";

const money = (usd, iqd) => formatPrice(usd, iqd, "IQD");

/**
 * The return (الاسترجاع) button and its item picker, for one order.
 *
 * Opens a list of every line in the order. Staff choose how many units of each
 * came back — one pair of three, a whole line, or everything with "return all"
 * — and see, before confirming, how many units go back to stock and how much
 * money that hands back. The server recomputes all of it; the preview here uses
 * the same arithmetic (lib/orders/returns.ts) so the two agree.
 *
 * Shown on every order. On an order that is cancelled or already fully
 * returned it stays visible but disabled, so staff can see why.
 *
 * `onReturned(responseBody)` runs after the server has applied the return.
 */
export default function ReturnOrderButton({ order, onReturned, size = "default" }) {
  const t = useTranslations("Dashboard");
  const [open, setOpen] = React.useState(false);
  const [picked, setPicked] = React.useState({});
  const [reason, setReason] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");

  const items = order.items ?? [];
  const left = (item) => keptQuantity(item, order.status);
  const anythingLeft = items.some((item) => left(item) > 0);
  const returnable = canReturnOrder(order.status) && anythingLeft;
  const isPaid = order.paymentStatus === "PAID";

  const pickedOf = (item) => Math.min(left(item), Math.max(0, picked[item.id] ?? 0));
  const units = items.reduce((sum, item) => sum + pickedOf(item), 0);
  const allPicked = items.every((item) => pickedOf(item) === left(item));

  // Money this return hands back: the new cumulative refund less what earlier
  // returns already refunded.
  const refundAfter = refundFor(
    order,
    items.map((item) => ({ ...item, returnedQuantity: (item.returnedQuantity ?? 0) + pickedOf(item) }))
  );
  const preview = {
    iqd: refundAfter.refundedIqd - refundedIqdOf(order),
    usd: Math.round((refundAfter.refunded - refundedUsdOf(order)) * 100) / 100,
  };

  const setQty = (item, value) =>
    setPicked((prev) => ({ ...prev, [item.id]: Math.min(left(item), Math.max(0, value)) }));

  const pickAll = () =>
    setPicked(Object.fromEntries(items.map((item) => [item.id, left(item)])));

  const openDialog = (e) => {
    e.stopPropagation();
    setError("");
    setReason("");
    // Nothing pre-selected: the common case is "some of it came back", and a
    // pre-filled "everything" is one careless click from the wrong return.
    setPicked({});
    setOpen(true);
  };

  const submit = async () => {
    if (units === 0) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch(`/api/orders/${order.id}/return`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason,
          items: items
            .filter((item) => pickedOf(item) > 0)
            .map((item) => ({ itemId: item.id, quantity: pickedOf(item) })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          data.reason === "ORDER_HAS_PAYMENT_IN_PROGRESS"
            ? t("returnPaymentInProgress")
            : data.reason === "ORDER_NOT_RETURNABLE"
              ? t("returnNotAllowed")
              : data.reason === "INVALID_ITEMS" || data.reason === "NOTHING_TO_RETURN"
                ? t("returnInvalidItems")
                : data.error || t("returnFailed")
        );
        return;
      }
      setOpen(false);
      onReturned?.(data);
    } catch {
      setError(t("returnFailed"));
    } finally {
      setSaving(false);
    }
  };

  const small = size === "sm";

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size={small ? "sm" : "default"}
        disabled={!returnable}
        title={returnable ? t("returnOrder") : t("returnNotAllowed")}
        onClick={openDialog}
        className={
          small
            ? "!h-auto !py-2 !px-3 !w-auto text-xs font-semibold gap-1.5 rounded-lg shadow-sm bg-amber-50 text-amber-700 hover:bg-amber-100 border-amber-200"
            : "!h-auto !py-2 !px-5 !w-auto text-sm font-bold gap-2 rounded-full shadow-sm bg-amber-50 text-amber-700 hover:bg-amber-100 border-amber-200"
        }
      >
        <Undo2 className={small ? "h-3.5 w-3.5" : "h-4 w-4"} />
        {order.status === "RETURNED" ? t("returned") : t("returnOrder")}
      </Button>

      <Dialog open={open} onOpenChange={(v) => !saving && setOpen(v)}>
        <DialogContent
          className="sm:max-w-xl max-h-[90vh] overflow-y-auto"
          onClick={(e) => e.stopPropagation()}
        >
          <DialogHeader>
            <DialogTitle>
              {t("returnOrder")} {orderLabel(order.id)}
            </DialogTitle>
            <DialogDescription>{t("returnPickDesc")}</DialogDescription>
          </DialogHeader>

          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold">{t("returnItemsTitle")}</span>
            <div className="flex gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setPicked({})} disabled={saving || units === 0}
                className="!h-auto !py-1.5 !px-3 !w-auto text-xs">
                {t("returnClear")}
              </Button>
              <Button type="button" size="sm" onClick={pickAll} disabled={saving || allPicked}
                className="!h-auto !py-1.5 !px-3 !w-auto text-xs bg-amber-600 text-white hover:bg-amber-700">
                {t("returnAll")}
              </Button>
            </div>
          </div>

          <div className="flex flex-col divide-y rounded-lg border">
            {items.map((item) => {
              const max = left(item);
              const qty = pickedOf(item);
              const already = (item.quantity ?? 0) - max;
              const cover = coverFor(item.product?.images, item.product?.colorImages, item.color);
              return (
                <div key={item.id} className={`flex items-center gap-3 p-3 ${max === 0 ? "opacity-50" : ""}`}>
                  <div className="h-14 w-14 shrink-0 overflow-hidden rounded-md border bg-gray-50">
                    {cover ? (
                      <Image src={cover} alt="" width={56} height={56} sizes="56px" className="h-full w-full object-contain" />
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-bold">
                      {item.product?.titleAr || item.product?.titleEn || t("unknownProduct")}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {item.size && <span>{t("size")}: {item.size} · </span>}
                      {item.color && <span>{t("color")}: {item.color} · </span>}
                      <span dir="ltr">{money(item.price, item.priceIqd)}</span>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {t("returnBought", { count: item.quantity })}
                      {already > 0 && <span className="font-semibold text-slate-600"> · {t("returnAlready", { count: already })}</span>}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1" dir="ltr">
                    <Button type="button" variant="outline" size="icon" aria-label="-"
                      className="h-8 w-8" disabled={saving || qty === 0} onClick={() => setQty(item, qty - 1)}>
                      <Minus className="h-3.5 w-3.5" />
                    </Button>
                    <span className="w-14 text-center text-sm font-bold tabular-nums">
                      {qty} / {max}
                    </span>
                    <Button type="button" variant="outline" size="icon" aria-label="+"
                      className="h-8 w-8" disabled={saving || qty >= max} onClick={() => setQty(item, qty + 1)}>
                      <Plus className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>

          {units > 0 && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
              <div className="flex justify-between">
                <span>{t("returnUnitsToStock")}</span>
                <span className="font-bold">{units}</span>
              </div>
              <div className="flex justify-between">
                <span>{t("returnRefundAmount")}</span>
                <span className="font-bold" dir="ltr">{money(preview.usd, preview.iqd)}</span>
              </div>
              {allPicked && (
                <p className="mt-2 text-xs font-semibold text-slate-600">{t("returnWholeOrderNote")}</p>
              )}
            </div>
          )}

          {isPaid && units > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm font-semibold text-amber-800">
              {t("returnPaidWarning")}
            </div>
          )}

          <div className="flex flex-col gap-2">
            <label htmlFor={`return-reason-${order.id}`} className="text-sm font-semibold">
              {t("returnReason")}
            </label>
            <Textarea
              id={`return-reason-${order.id}`}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              rows={2}
              disabled={saving}
              placeholder={t("returnReasonPlaceholder")}
            />
          </div>

          {error && (
            <p className="rounded-md border border-red-200 bg-red-50 p-2 text-xs font-semibold text-red-600">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={saving}>
              {t("cancel")}
            </Button>
            <Button
              onClick={submit}
              disabled={saving || units === 0}
              className="bg-amber-600 text-white hover:bg-amber-700"
            >
              {saving ? t("returning") : units > 0 ? t("confirmReturnUnits", { count: units }) : t("confirmReturn")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
