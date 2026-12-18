import React, { useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { CirclePlay, QrCode, X } from "lucide-react";
import { IPHONE_STORE_URL } from "../../../lib/config";
import { trackIPhoneClick } from "../../../lib/analytics.js";
import { copy } from "../../../lib/copy";
import { IPhoneShowcase } from "../../iphone/IPhoneShowcase.jsx";
import { IPhoneStage } from "../../iphone/IPhoneStage.jsx";
import "./iphone-card.css";

export default function IPhoneOnboardingCard({ enterDelay, onDismiss }) {
  const [dismissed, setDismissed] = useState(false);
  const reduced = useReducedMotion();
  const Icon = IPHONE_STORE_URL ? QrCode : CirclePlay;
  return (
    <AnimatePresence onExitComplete={onDismiss}>
      {!dismissed && (
        <motion.div
          key="iphone"
          className="tt-iphone-card"
          initial={reduced ? false : { opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: enterDelay, duration: reduced ? 0 : .3 }}
          exit={{ opacity: 0, height: 0, transition: { delay: 0, duration: reduced ? 0 : .2 } }}
        >
          <Dialog.Root>
            <Dialog.Trigger className="tt-iphone-card-trigger"
              onClick={() => trackIPhoneClick("dashboard", IPHONE_STORE_URL ? "show_qr" : "demo")}>
              <span className="tt-iphone-card-art"><IPhoneStage compact /></span>
              <span className="tt-iphone-card-text">
                <strong>{copy("landing.v2.install.os_iphone")}</strong>
                <span>{copy("iphone.card_description")}</span>
                <span className="tt-iphone-card-action">
                  <Icon size={15} aria-hidden />
                  {IPHONE_STORE_URL ? copy("iphone.card_download") : copy("iphone.card_demo")}
                </span>
              </span>
            </Dialog.Trigger>
            <Dialog.Portal>
              <Dialog.Backdrop className="tt-iphone-backdrop" />
              <Dialog.Viewport className="fixed inset-0 z-[101] flex items-center justify-center overscroll-contain p-4">
                <Dialog.Popup className="tt-iphone-dialog font-oai">
                  <Dialog.Title className="sr-only">{copy("landing.v2.install.os_iphone")}</Dialog.Title>
                  <Dialog.Close className="tt-iphone-close" aria-label={copy("shared.dialog.close")}>
                    <X size={18} aria-hidden />
                  </Dialog.Close>
                  <IPhoneShowcase source="dashboard" />
                </Dialog.Popup>
              </Dialog.Viewport>
            </Dialog.Portal>
          </Dialog.Root>
          <button className="tt-iphone-close" type="button" aria-label={copy("iphone.card_dismiss")}
            onClick={() => setDismissed(true)}>
            <X size={14} aria-hidden />
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
