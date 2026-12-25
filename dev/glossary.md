# Open Science

Open Science is a shop for research writing and editing services.

## Language

**Customer**:
A person who uses the shop to request and pay for research services. The Customer may be distinct from the student or researcher named in the request.
_Avoid_: Student, User

**Manager**:
The shop operator responsible for reviewing Orders and Revision Requests, managing prices, and releasing Deliverables.
_Avoid_: Admin, Supervisor

**Research Service**:
A catalog offering for thesis proposal writing, research-project proposal writing, proposal editing, thesis writing, thesis editing, or article writing based on a thesis or research project.
_Avoid_: Product, Subscription

**Degree**:
The academic qualification level selected for thesis proposal writing or thesis writing. Each Degree has an independent Base Price for each of those services.
_Avoid_: Major, Program

**Major**:
The field of study supplied by the customer for a thesis-related service. A Major is eligible at every listed Degree.
_Avoid_: Degree, Study Type

**Base Price**:
The starting price of a Research Service before any Rush surcharge, set per Degree when the service uses degree-based pricing.
_Avoid_: Quote, Wallet Credit

**Order Draft**:
A customer's in-progress request for a research service, valid for one hour from its start or until the Deposit is paid, whichever comes first. Choosing a bot action outside that draft's flow immediately discards it before the chosen action proceeds.
_Avoid_: Unpaid Order, Shopping Cart

**Order**:
A request for a research service confirmed by successful payment of the Deposit. A newly confirmed Order awaits Manager Acceptance.
_Avoid_: Draft, Subscription

**Deposit**:
The first installment of the quoted price, whose successful payment confirms the Order.
_Avoid_: Booking Fee, Full Payment

**Manager Acceptance**:
The Manager's decision to take on a confirmed Order. It marks the start of the delivery period.
_Avoid_: Order Confirmation, Payment Confirmation

**Order Rejection**:
The Manager's decision not to take on a confirmed Order. The rejected Order remains in the customer's order history, and the full Deposit is refunded to its original payment source.
_Avoid_: Draft Discard, Customer Cancellation

**Customer Cancellation**:
The closure of a confirmed Order at the customer's request through Support, subject to a Manager's decision. The Order records the decision and any refund amount.
_Avoid_: Draft Discard, Order Rejection

**Price Offer**:
The Standard and Rush prices currently offered for an Order Draft. If either total changes before the customer chooses, the updated offer needs a new selection.
_Avoid_: Quote, Invoice

**Quote**:
The price and delivery option locked when a customer chooses one of the current prices in a Price Offer. Later price changes do not affect either installment of that Quote.
_Avoid_: Price Offer, Base Price

**Rush**:
The higher-priced delivery option with a shorter delivery period than Standard for the same Research Service.
_Avoid_: Priority Queue, Expedited Payment

**Standard**:
The regular delivery option for a Research Service, without a Rush surcharge.
_Avoid_: Default Quote

**Wallet**:
A customer's balance of internal store credit denominated in Stars. Its credit cannot be withdrawn or transferred as Telegram Stars.
_Avoid_: Telegram Balance, Cash Wallet

**Telegram Stars**:
The native Telegram payment currency accepted by the shop for charges and Wallet Top-Ups.
_Avoid_: Wallet Credit

**Installment Payment**:
The settlement of one installment of a Quote using Telegram Stars, Wallet Credit, or both. The Deposit and Final Payment are separate Installment Payments.
_Avoid_: Wallet Top-Up, Single Order Payment

**Wallet Credit**:
Non-withdrawable store credit that a customer may use toward a Deposit, Final Payment, or paid Revision. It can cover the entire charge or be combined with Telegram Stars for the remainder.
_Avoid_: Transferable Stars, Cash Balance

**Gift Code**:
A single-use code, optionally time-limited, redeemable for unrestricted Wallet Credit. Credit from a Gift Code has no service restriction and does not change the Quote.
_Avoid_: Discount Code, Coupon

**Gift Code Redemption**:
The one-time exchange of a Gift Code for Wallet Credit. Its credit persists independently of any Order Draft open at the time of redemption.
_Avoid_: Price Adjustment, Discount Reservation

**Final Payment**:
The second installment of the Quote, due when the work is ready and required before the Deliverable is released.
_Avoid_: Delivery Fee, Deposit

**Wallet Top-Up**:
A purchase of Wallet Credit with Telegram Stars. Credit from a Wallet Top-Up counts as customer-funded when spent.
_Avoid_: Gift Code Redemption, Referral Reward

**Qualifying Purchase**:
A fully paid and successfully delivered Order funded at least in part by the referred customer's direct Telegram Stars payment or spent Wallet Top-Up credit. An Order funded solely by Gift Codes or Referral Rewards is not a Qualifying Purchase.
_Avoid_: Deposit, Fully Subsidized Order

**Referral Reward**:
The fixed credit of 100 Stars granted to the referrer for each Qualifying Purchase by their referred customer.
_Avoid_: Commission, Telegram Stars Transfer

**Invitation Link**:
A customer's dedicated link through which a purchase can be attributed to that customer for a Referral Reward.
_Avoid_: Gift Code, Discount Code

**Synthetic Data**:
Simulated data used as the basis for thesis findings when the customer supplies neither a findings chapter nor study data. The Manager is responsible for identifying simulated data in the work; this choice does not restrict ordering or final delivery.
_Avoid_: Observed Data, Study Data

**Deliverable**:
The package of completed files released to the customer after the Final Payment. It contains the document in PDF and DOCX, plus slides for a proposal or thesis.
_Avoid_: Uploaded Source File, Order

**Revision Request**:
A customer's request for changes to a delivered document, supplied as text or a DOCX file and editable until the Manager confirms it. A confirmed request has a four-day turnaround from confirmation.
_Avoid_: Editing Order, New Order

**Free Revision**:
The single no-charge revision available for an Order when the customer submits the Revision Request within one month of successful delivery. A later Manager confirmation does not change eligibility.
_Avoid_: Unlimited Revisions, Editing Service

**Paid Revision**:
A revision requested after the one-month eligibility period or after the Order's Free Revision has been used. Its service-specific fee is due after the Manager reviews the request and before the Manager confirms it.
_Avoid_: Final Payment, Editing Order
