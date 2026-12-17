"use client";

import React from "react";
import { useTranslations } from "next-intl";
import { Undo2 } from "lucide-react";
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

/**
 * The return (الاسترجاع) button and its confirmation, for one order.
 *
 * Shown on every order. On an order that is already cancelled or returned it
 * stays visible but disabled, so staff can see the action exists and why it is
 * unavailable rather than wondering where it went.
 *
 * `onReturned(responseBody)` runs after the server has applied the return, so
 * the caller can refresh its own state.
 */
export default function ReturnOrderButton({ order, onReturned, size = "default" }) {
  const t = useTranslations("Dashboard");
  const [open, setOpen] = React.useState(false);
  const [reason, setReason] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");

  const returnable = canReturnOrder(order.status);
  const isPaid = order.paymentStatus === "PAID";

  const submit = async () => {
    setSaving(true);
    setError("");
    try {
      const res = await fetch(`/api/orders/${order.id}/return`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          data.reason === "ORDER_HAS_PAYMENT_IN_PROGRESS"
            ? t("returnPaymentInProgress")
            : data.reason === "ORDER_NOT_RETURNABLE"
              ? t("returnNotAllowed")
              : data.error || t("returnFailed")
        );
        return;
      }
      setOpen(false);
      setReason("");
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
        onClick={(e) => {
          e.stopPropagation();
          setError("");
          setOpen(true);
        }}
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
        <DialogContent className="sm:max-w-md" onClick={(e) => e.stopPropagation()}>
          <DialogHeader>
            <DialogTitle>
              {t("returnOrder")} {orderLabel(order.id)}
            </DialogTitle>
            <DialogDescription>{t("returnOrderDesc")}</DialogDescription>
          </DialogHeader>

          {isPaid && (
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
              rows={3}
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
              disabled={saving}
              className="bg-amber-600 text-white hover:bg-amber-700"
            >
              {saving ? t("returning") : t("confirmReturn")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
