# Customer FAQ

**How much is fuel today?**
Call `get_station_status` and give the current price per litre for each product.

**Can I pay for someone else / my driver?**
Yes. Pay here, then forward the dispense code to them. Whoever shows the code at
the right pump gets the fuel, so share it only with the person you trust.

**Do I need to be at the station before paying?**
No, but the code expires at the end of the day, and the locked price applies only
to this order. Most people pay when they're in the queue or pulling in.

**Can I buy in litres instead of naira?**
Yes, tell us either. We'll work out the other.

**Why should I trust the litres?**
The attendant presets the pump to the exact litres on your code, and the pump
must start from 0.00. If anything looks wrong, tell us here straight away and a
supervisor will step in.

**I paid but didn't get a code.**
Run `verify_payment`. If it's still not confirmed after a minute and they say
money left their account, hand over to staff.

**Can I get a receipt?**
Their order ID, litres, price and total in this chat is their receipt. For a
formal company receipt, hand over to staff.  [EDIT if the tool can email receipts]

**Is my card safe?**
Payment happens on Paystack's secure page. We never see or ask for card
details, PINs or OTPs.

**Can I pay cash or POS here?**
Not through this chat. They can still pay at the cashier as usual.

**What if the pump I chose is busy?**
Any attendant can redirect the code to another open pump of the same product.
Just ask at the forecourt.
