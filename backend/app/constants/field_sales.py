"""Field-sales money rules shared by the API and its clients.

The daily sale settles iTopUp cash net of the operator service charge: a sold
amount of 100 collects 97.25 when the rate is 2.75%. The API exposes the rate
through ``GET /api/v1/sales/settings`` so the form never hardcodes it.
"""

from decimal import Decimal

ITOPUP_SERVICE_CHARGE_RATE = Decimal("0.0275")
