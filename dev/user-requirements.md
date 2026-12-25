# User Requirements

## Open Science
- A start-up and online shop.
- Language is Persian.
- Name: `Open Science` or in Persian `اوپن ساینس`.
- This start-up provides research services including thesis and proposal writing to university students.
- What is this start-up: `Telegram Bot` + `Telegram Channel` + `Telegram Support Account` + `Email support` + `Backend on a VPS` + `Database` + `Manager Dashboard` + `Telegram native payments in Stars only`.

## Bot Commands

1. `/start` (شروع مجدد)
2. `/purchase` (فروشگاه)
3. `/subscriptions` (سفارش‌های قبلی)
4. `/wallet` (کیف پول)
5. `/support` (پشتیبانی)
6. `/terms` (شرایط)
7. `/price` (قیمت‌ها)

## Bot Features

- To use the bot, user must be a member of the public channel. Any time user wants to use the bot (even after purchasing) his membership must be checked.

### Bot Items

1. `فروشگاه`
2. `سفارش‌های من`
3. `کیف پول`
4. `کد دعوت`
5. `قیمت‌ها`
6. `پشتیبانی`

- Items are listed in two columns and there is emoji beside each.

## Bot Support

- Only shows this message: "کاربر گرامی، برای ارتباط با پشتیبانی با آی‌دی زیر در تماس باشید: @open_science_admin"

## Wallet

- Shows the wallet balance
- Only telegram star
- Option-1: `افزایش موجودی`
- Option-2: `اعمال کد هدیه`

## Invitation Code

- Message: `می‌توانید با معرفی ربات به دوستان خود از طریق لینک اختصاصی خود، اعتبار رایگان دریافت کنید`
- Shows the user's stat
- Generates a link for each user (https://t.me/open_science_bot?start=ref_usersID).
- For each purchase by this referal code, the first user recieves a fix amount of 100 stars in his wallet.

## Shop items

1. `نگارش پروپوزال پایان‌نامه`
2. `نگارش پروپوزال طرح تحقیقاتی`
3. `ویرایش پروپوزال نوشته شده`
4. `نگارش پایان‌نامه`
5. `ویرایش پایان‌نامه نوشته شده`
6. `نگارش مقاله بر اساس پایان‌نامه یا طرح تحقیقاتی`

## User flow for `نگارش پروپوزال پایان‌نامه`:

Step-1
- Goal: User types the name of his university.
- Message: `نام دانشگاه محل تحصیل خود را وارد کنید`

Step-2
- Goal: User chooses his degree.
- Message: `مقطع تحصیلی خود را انتخاب کنید`
- Option-1: `دکتری فوق تخصصی بالینی`
- Option-2: `دکتری تخصصی بالینی`
- Option-3: `دکتری حرفه‌ای`
- Option-4: `PhD`
- Option-5: `کارشناسی ارشد`

Step-3
- Goal: The Customer types their Major as free text. All fields of study are eligible for every listed Degree.
- Message: `نام رشته تحصیلی خود را وارد کنید`

Step-4
- Goal: User types the title of his proposal.
- Message: `عنوان پروپوزال خود را وارد کنید`
- He can edit's it later until the manager accepts the order.

Step-5
- Goal: User chooses the type of the study.
- Message: `نوع مطالعه خود را انتخاب کنید`
- Option-1: `مشاهده‌ای`
- Option-2: `گزارش مورد (Case Report)`
- Option-3: `مجموعه موارد (Case Series)`
- Option-4: `مقطعی (Cross-sectional)`
- Option-5: `مورد-شاهدی (Case-control)`
- Option-6: `هم‌گروهی (Cohort)`
- Option-7: `آزمایشگاهی و پیش‌بالینی`
- Option-8: `مداخله‌ای`
- Option-9: `مروری`
- Option-10: `نوع مطالعه را نمی‌دانم`

Step-6
- Goal: User types the name of the student.
- Message: `نام و نام خانوادگی دانشجو را وارد کنید`

Step-7
- Goal: User types the name of the supervisor(s)
- Message: `نام استاد(ان) راهنما خود را وارد کنید`

Step-8
- Goal: User types the name of the advisor(s)
- Message: `نام استاد(ان) مشاور خود را وارد کنید`
- This one can be empty

Step-9
- Goal: User can types extra details up to 500 words.
- Message: `توضیحات اضافه خود را وارد کنید`
- No file or attachment is allowed.
- This one can be left empty.

Step-10
- User can write discount code.
- This item can be empty.

Step-11
- User sees the price.
- Initial Base Prices by Degree from step 2:
- Option-1: 1000 stars
- Option-2: 900 stars
- Option-3: 800 stars
- Option-4: 800 stars
- Option-5: 700 stars
- There is a `عجله دارم` option that reduces the timespan for proposal from 7 days to 3 days and adds +150 stars to the price.
- If either displayed total changes before selection, show the updated Price Offer and ask the Customer to choose again.
- Selecting a current standard or Rush price fixes the Quote. Later price changes do not affect either half, even before the Deposit is paid.

- User pays half of the price.
- After the timespan, user gets a notification `پروپوزال شما آماده است!` then pays the second half of the price.
- After the payment, files (A `proposal.zip` file which includes `proposal.pdf`, `proposal.docx`, `slides.pdf`, `slides.html`) send to the user.
- User has a single free revision right for 1 month after recieving the files.
- If he wants to ask for revision, he can send .docx file or can paste text in the chat with bot. User can edit text or file until the manager confirms the request for revision.
- Timespan for revision is fixed and is 4 days.
- If user needs more revisions or if he asks after 1 month period, he will be charged 100 stars.

## User flow for `نگارش پروپوزال طرح تحقیقاتی` :

Step-1
- Goal: User types the name of the university.
- Message: `نام دانشگاه محل انجام مطالعه را وارد کنید`

Step-2
- Goal: User types the title of the research.
- Message: `عنوان طرح تحقیقاتی را وارد کنید`

Step-3
- Goal: User chooses the type of the study.
- Message: `نوع مطالعه خود را انتخاب کنید`
- Option-1: `مشاهده‌ای`
- Option-2: `گزارش مورد (Case Report)`
- Option-3: `مجموعه موارد (Case Series)`
- Option-4: `مقطعی (Cross-sectional)`
- Option-5: `مورد-شاهدی (Case-control)`
- Option-6: `هم‌گروهی (Cohort)`
- Option-7: `آزمایشگاهی و پیش‌بالینی`
- Option-8: `مداخله‌ای`
- Option-9: `مروری`
- Option-10: `نوع مطالعه را نمی‌دانم`

Step-4
- Goal: User types the name of the main researcher.
- Message: `نام و نام خانوادگی پژوهشگر اصلی را وارد کنید`

Step-5
- Goal: User types the name of the other researcher(s).
- Message: `نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید`
- This item can be empty.

Step-6
- Goal: User can types extra details up to 500 words.
- Message: `توضیحات اضافه خود را وارد کنید`
- No file or attachment is allowed.
- This one can be empty.

Step-7
- User can write discount code.
- This item can be empty.
-
Step-8
- User sees the price. Which is 800 stars
- There is a `عجله دارم` option that reduces the timespan for proposal from 7 days to 3 days and adds +150 stars to the price.
- If either displayed total changes before selection, show the updated Price Offer and ask the Customer to choose again.
- Selecting a current standard or Rush price fixes the Quote. Later price changes do not affect either half, even before the Deposit is paid.

- User pays half of the price.
- After the timespan, user gets a notification `پروپوزال شما آماده است!` then pays the second half of the price.
- After the payment, files (A `proposal.zip` file which includes `proposal.pdf`, `proposal.docx`, `slides.pdf`, `slides.html`) send to the user.
- User has a single free revision right for 1 month after recieving the files.
- If he wants to ask for revision, he can send .docx file or can paste text in the chat with bot. User can edit text or file until the manager confirms the request for revision.
- Timespan for revision is fixed and is 4 days.
- If user needs more revisions or if he asks after 1 month period, he will be charged 100 stars.

## User flow for `ویرایش پروپوزال نوشته شده` :

Step-1
- Goal: User sends the proposal file.
- Message: `فایل پروپوزال خود را بارگزاری کنید`

Step-2
- Goal: User sends the proposal comments.
- Can be text and/or file.
- Message: `اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگزاری نمایید.`

Step-3
- Goal: User can types extra details up to 500 words.
- Message: `توضیحات اضافه خود را وارد کنید`
- No file or attachment is allowed.
- This one can be empty.

Step-4
- User can write discount code.
- This item can be empty.

Step-5
- User sees the price. Which is 800 stars
- There is a `عجله دارم` option that reduces the timespan for proposal from 7 days to 3 days and adds +150 stars to the price.
- If either displayed total changes before selection, show the updated Price Offer and ask the Customer to choose again.
- Selecting a current standard or Rush price fixes the Quote. Later price changes do not affect either half, even before the Deposit is paid.

- User pays half of the price.
- After the timespan, user gets a notification `پروپوزال شما آماده است!` then pays the second half of the price.
- After the payment, files (A `proposal.zip` file which includes `proposal.pdf`, `proposal.docx`, `slides.pdf`, `slides.html`) send to the user.
- User has a single free revision right for 1 month after recieving the files.
- If he wants to ask for revision, he can send .docx file or can paste text in the chat with bot. User can edit text or file until the manager confirms the request for revision.
- Timespan for revision is fixed and is 4 days.
- If user needs more revisions or if he asks after 1 month period, he will be charged 100 stars.

## User flow for `نگارش پایان‌نامه` :

Step-1
- Goal: User types the name of his university.
- Message: `نام دانشگاه محل تحصیل خود را وارد کنید`

Step-2
- Goal: User chooses his degree.
- Message: `مقطع تحصیلی خود را انتخاب کنید`
- Option-1: `دکتری فوق تخصصی بالینی`
- Option-2: `دکتری تخصصی بالینی`
- Option-3: `دکتری حرفه‌ای`
- Option-4: `PhD`
- Option-5: `کارشناسی ارشد`

Step-3
- Goal: The Customer types their Major as free text. All fields of study are eligible for every listed Degree.
- Message: `نام رشته تحصیلی خود را وارد کنید`

Step-4
- Goal: User sends the proposal file.
- Message: `فایل پروپوزال خود را بارگزاری کنید`

Step-5
- Goal: User sends the results of the study (if he has it).
- Message: `آیا فصل یافته‌های پایان‌نامه شما نوشته شده است؟`
- Option-1: `بله`
- Option-2: `خیر`
- If `yes` => Message: `فایل فصل یافته‌ها را ارسال کنید.` => price and etc.
- If `no`=> next step

Step-6
- Goal: User sends the extracted data of the study (if he has it).
- Message: `آیا داده‌های مطالعه شما آماده می‌باشد؟`
- Option-1: `بله`
- Option-2: `خیر`
- If `yes` => Message: `داده‌های مطالعه را ارسال کنید.` => price and etc.
- If `no`=> next step

Step-7
- Message: `تمایل دارید که برای مطالعه شما از داده‌های سنتتیک استفاده شود؟`
- Only one option: `بله`

Step-8
- User sees the price.
- Initial Base Prices by Degree from step 2:
- Option-1: 3250 stars
- Option-2: 3000 stars
- Option-3: 2800 stars
- Option-4: 2800 stars
- Option-5: 2500 stars
- There is a `عجله دارم` option that reduces the timespan for thesis from 21 days to 7 days and adds +800 stars to the price.
- If either displayed total changes before selection, show the updated Price Offer and ask the Customer to choose again.
- Selecting a current standard or Rush price fixes the Quote. Later price changes do not affect either half, even before the Deposit is paid.

- User pays half of the price.
- After the timespan, user gets a notification `پایان‌نامه شما آماده است!` then pays the second half of the price.
- After the payment, files (A `thesis.zip` file which includes `thesis.pdf`, `thesis.docx`, `slides.pdf`, `slides.html`) send to the user.
- User has a single free revision right for 1 month after recieving the files.
- If he wants to ask for revision, he can send .docx file or can paste text in the chat with bot. User can edit text or file until the manager confirms the request for revision.
- Timespan for revision is fixed and is 4 days.
- If user needs more revisions or if he asks after 1 month period, he will be charged 350 stars.

## User flow for `ویرایش پایان‌نامه نوشته شده` :

Step-1
- Goal: User sends the thesis file.
- Message: `فایل پایان‌نامه خود را بارگزاری کنید`

Step-2
- Goal: User sends the thesis comments.
- Can be text and/or file.
- Message: `اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگزاری نمایید.`

Step-3
- Goal: User can types extra details up to 500 words.
- Message: `توضیحات اضافه خود را وارد کنید`
- No file or attachment is allowed.
- This one can be empty.

Step-4
- User can write discount code.
- This item can be empty.

Step-5
- User sees the price. Which is 800 stars
- There is a `عجله دارم` option that reduces the timespan for proposal from 7 days to 3 days and adds +150 stars to the price.
- If either displayed total changes before selection, show the updated Price Offer and ask the Customer to choose again.
- Selecting a current standard or Rush price fixes the Quote. Later price changes do not affect either half, even before the Deposit is paid.

- User pays half of the price.
- After the timespan, user gets a notification `پایان‌نامه شما آماده است!` then pays the second half of the price.
- After the payment, files (A `thesis.zip` file which includes `thesis.pdf`, `thesis.docx`, `slides.pdf`, `slides.html`) send to the user.
- User has a single free revision right for 1 month after recieving the files.
- If he wants to ask for revision, he can send .docx file or can paste text in the chat with bot. User can edit text or file until the manager confirms the request for revision.
- Timespan for revision is fixed and is 4 days.
- If user needs more revisions or if he asks after 1 month period, he will be charged 350 stars.

## User flow for `نگارش مقاله بر اساس پایان‌نامه یا طرح تحقیقاتی` :

Step-1
- Goal: User sends the thesis file.
- Message: `فایل پایان‌نامه خود را بارگزاری کنید`

Step-3
- Goal: User can types extra details up to 500 words.
- Message: `توضیحات اضافه خود را وارد کنید`
- No file or attachment is allowed.
- This one can be empty.

Step-4
- User can write discount code.
- This item can be empty.

Step-5
- User sees the price. Which is 800 stars
- There is a `عجله دارم` option that reduces the timespan for proposal from 7 days to 3 days and adds +150 stars to the price.
- If either displayed total changes before selection, show the updated Price Offer and ask the Customer to choose again.
- Selecting a current standard or Rush price fixes the Quote. Later price changes do not affect either half, even before the Deposit is paid.

- User pays half of the price.
- After the timespan, user gets a notification `مقاله شما آماده است!` then pays the second half of the price.
- After the payment, files (A `paper.zip` file which includes `paper.pdf`, `paper.docx`) send to the user.
- User has a single free revision right for 1 month after recieving the files.
- If he wants to ask for revision, he can send .docx file or can paste text in the chat with bot. User can edit text or file until the manager confirms the request for revision.
- Timespan for revision is fixed and is 4 days.
- If user needs more revisions or if he asks after 1 month period, he will be charged 350 stars.
  
## Discounts

- Manager can generate discount codes in the panel.
- Each code is `one time use` and can have expiration date or not.
- A code can be dedicated to all or some of the products.
- Each code adds a certain amount of stars to the user's wallet.

## Manager Dashboard Features

- Customer management
- Order management
- Independent service and degree pricing
- Standard and urgent delivery settings
- Discount code generation
- Deposit and final payment tracking
- Document upload and delivery
- Revision management
- Wallet and referral management
- Revenue statistics
- Automated notification management
- Manager activity logs

## Technology stack

- Telegram bot =	Aiogram 3
- Backend =	Django
- REST API = Django REST Framework
- Manager dashboard	= Django Unfold
- Database =	PostgreSQL
- Bot conversation state = Redis alternative: Valkey
- Background tasks =	Celery
- Reverse proxy and HTTPS	= Caddy
- Deployment	= Docker Compose
- Payment	= Telegram Bot API (XTR)
- File storage	Private VPS storage + Telegram Private Channel

### Django Modules

- `users` =	User profiles and Telegram identities
- `catalog` =	Services, degrees and base prices
- `orders` =	Order forms and order lifecycle
- `quotes` =	Price calculation and locked pricing
- `payments` =	Telegram Stars and installment payments
- `discounts` =	Discount codes and redemption
- `referrals`	= Invitation codes and rewards
- `wallet` =	Internal credit balance and transaction ledger
- `deliverables` =	ZIP files and document delivery
- `revisions` =	Free and paid revision requests
- `support` =	Customer support
- `notifications` =	Automated Telegram notifications
- `audit` =	Manager activities and modification history

## Other Points

- Store two separate payment records linked to a locked quote.
- Rewards are granted only after a qualifying successful purchase.
- Treat the wallet as internal, non-withdrawable store credit denominated in Stars, rather than actual transferable Telegram Stars.
- Deadline starts after manager acceptance.
- Calculate the one-month eligibility period from successful document delivery.
- The Manager can view and change prices in the dashboard. Each Degree has an independent Base Price, even when two Degrees start at the same price.
