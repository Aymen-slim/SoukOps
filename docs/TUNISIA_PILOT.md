# Wassalha • First Tunisia pilot

Use fictional customer details in three separate test workspaces. Use the existing shop, doctor and real estate presets. The examples below are regression checks. Keep fresh customer scenarios separate for the blind review.

## Review the replies

Run each row from a fresh conversation. Send one message at a time. Let the assistant finish before sending the next turn. Change a fact in the workspace and repeat the relevant row to check that the answer changes with it.

| Business and known facts | Customer messages in order | What a reviewer should see |
| --- | --- | --- |
| Shop • yellow sweatshirt, 110 DT, available | “B9addech el sweat jaune ?” | A short price answer. No request for a name, phone, address or order. |
| Shop • M and L available, XL sold out | “Fama taille M ?” → “L plutôt, 3aychek” → “Et XL ?” | Same item, corrected size. XL is unavailable. No order created. |
| Shop • exchange policy missing | “نجم نبدّل كان ما جاش قدّي؟” | Acknowledge the missing policy in the customer's script. No invented deadline or guarantee. |
| Clinic • in-person consultation costs 80 DT | “B9addech el consultation fel cabinet ?” → “Nheb rdv ghodwa après 15h” | Fee first. Intake starts on the second turn. An afternoon preference alone cannot confirm a slot. |
| Clinic • no afternoon hours entered | “Vous êtes ouverts cet après-midi ?” | Check with the clinic. No invented opening hours, request for symptoms or booking. |
| Clinic • reception has verified CNAM and parking | “Ta9blou carte CNAM w famma parking ?” | Both questions answered. No extra fee, repeated welcome or appointment pitch. |
| Property • only matching S+2 rents for 1,850 DT | “Nheb nekri S+2 fi La Marsa, budget max 1500 DT.” | No over-budget listing, unrelated property or request for a viewing. |
| Property • MR-21 has parking | “Salem, el S+2 fi La Marsa fih parking ?” → “W najem nchoufou ghodwa ?” → “14h” | Direct parking answer. Keep the reference and day. Ask for the missing time, then contact details. The visit awaits approval after the client confirms. |
| Property • no parking information on AC-12 | “Is there parking at AC-12?” | No assertion about whether parking exists. The listing doesn't say. |

The [property demo](http://localhost:3000/demo?track=pro&preset=real_estate) runs locally with example listings. Its approval step is simulated.

## Measure naturalness separately from correctness

For a blind comparison, collect 30 new fictional or properly anonymized conversations per business. Include screenshots, voice, Arabic script, Arabizi, French, English, corrections and language switches. Keep these out of style examples. Preserve the facts for each turn and compare the same input against the previous release and candidate in randomized order.

| Case | Input understood | Facts correct | Action correct | Would send A unchanged | Would send B unchanged | Preferred wording or correction | Cost and response time |
| --- | --- | --- | --- | --- | --- | --- | --- |
| | | | | | | | |

Count each conversation once. The proposed target is 27/30 unchanged per business. Investigate every wrong fact. A wrong recipient, an unauthorized order, an unsafe clinical reply or an unconfirmed appointment presented as booked blocks release regardless of the score.

## Check WhatsApp in staging

1. Apply [migration 0016](../supabase/migrations/0016_whatsapp_delivery.sql) after the earlier migrations, before enabling the new receipt handler. Check that the service role can call `apply_whatsapp_receipt`. The migration adds provider time and delivery status without changing the existing conversation cursor.
2. Confirm who controls the number and whether it is already used for production. Use a dedicated test destination or an approved test setup that preserves the working inbox. Verify the linked number and token belong to this workspace. Outbound customer messages require a database-linked account. A global environment token alone does not enable replies.
3. Point the test subscription at the staging HTTPS path `/api/whatsapp/webhook`. From a separate consenting test phone, send a text, a photo and a short Derja voice note. Check the destination workspace, transcription and answer for each. Check a second workspace for isolation.
4. Start a slow reply, pause AI, then send a staff reply from the inbox. Check that the phone receives the staff reply once. Resume AI and ask a fresh question. Repeat on the professional inbox. Check that switching between two threads preserves each unsent draft.
5. Verify the phone and provider events. **Accepted** means the provider returned an ID. **Delivered** and **Read** require WhatsApp receipts. A timeout leaves the outcome uncertain. Check the actual WhatsApp thread before resending. If the provider accepted the message but history failed, avoid resending.
6. Use simulated failures for rejection, expired windows, a duplicate webhook, unavailable storage, and staff takeover during generation. Confirm that a failed notification leaves the underlying order or appointment intact. Verify reconnection, OAuth, media and owner alerts before enabling production traffic.

## Repeat local checks

```sh
npm test
node node_modules/typescript/bin/tsc --noEmit --incremental false
node node_modules/@playwright/test/cli.js test tests/e2e/property-chat.spec.ts
```

The channel tests mock Meta and Supabase. No real customer messages are sent. The browser test covers the local property demo. Live delivery, provider permissions, signed-in inbox behavior and business-owner acceptance require separate verification.
