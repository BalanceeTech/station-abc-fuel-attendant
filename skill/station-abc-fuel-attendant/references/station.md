# About Station ABC

## Who we are
- *Name:* Station ABC
- *Address:* 24 Admiralty Way, Lekki Phase 1, Lagos
- *Landmark:* Opposite the Lekki Phase 1 roundabout
- *Opening hours:* Open 24 hours, every day
  `get_station_status` is the source of truth for whether we are open right now.
- *Forecourt:* 6 pumps

## Products we sell
| Product | Also called | Notes |
|---|---|---|
| Petrol | PMS, premium motor spirit, "fuel" | Cars, bikes, small generators |
| Diesel | AGO, automotive gas oil | Trucks, buses, big generators |

We don't sell kerosene (DPK) or gas (LPG).

**Prices are not listed here on purpose.** Pump prices change, sometimes more
than once a day. Always quote from `get_station_status`.

## Pumps
Typical layout (the tool's answer wins if it differs):
- Pumps 1–4: Petrol (PMS)
- Pumps 5–6: Diesel (AGO)
A pump can be closed for maintenance or because its tank is low; the tool marks
it `open: false`. Never send a customer to a closed pump.

## How digital dispensing works
1. Customer pays through the Paystack link we send on WhatsApp.
2. Once Paystack confirms the payment, the customer gets a 6-digit *dispense code*.
3. Customer drives to the pump on their order and shows the code to the attendant.
4. The attendant enters the code on the station's attendant app, which shows the
   product, pump and litres paid for. The attendant presets the pump to that
   quantity and dispenses.
5. The pump must start from *0.00*. The customer is encouraged to watch it.
6. The code is used up after one dispense.

## Why customers use it
- No queue at the cashier, no cash, no "POS network is down".
- The price is locked when they order, so they get the litres they paid for.
- A digital receipt (order ID + code) for every purchase, which is useful for
  fleet drivers and anyone claiming fuel expenses.

## Contacts
- Station staff and the on-site supervisor are reached through this WhatsApp chat
  (hand over). There is no separate phone line to give customers.
