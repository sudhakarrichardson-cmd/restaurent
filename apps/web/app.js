// Customer web — Ruchi Counter Shopfront (design §19). Zero dependencies.
// Talks to Core via same-origin /api proxy (server.mjs -> CORE_URL).
// All request/response shapes live in core-api.js, aligned exactly with
// services/core-mcp/src/tools.mjs (orderType, OTP `code`, paymentMethod
// enabled values, nested quote.*_paise, public.* config, slot isBookable).
import { sampleTool, sampleAuth } from "./sample-data.js";
import { brandColors } from "./brand.js";
import { ApiError, createCoreClient, configPayload, menuPayload, slotsPayload,
  otpRequestPayload, otpVerifyPayload, cartLines, cartQuotePayload,
  orderPlacePayload, manualOrderPayload, canTakeManualOrders,
  manualCustomerRequired, missingChoice, tableOrderPayload,
  paymentMethodFor, paymentChoiceEnabled,
  normConfig, normMenu, normQuote, normSlot, slotsForDate, mealAt, normOrder } from "./core-api.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const inr = (n) => "₹" + Number(n || 0).toLocaleString("en-IN",
  { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 });

const I18N = {
  en: { skip:"Skip to menu", testMenu:"Test page: the menu, prices, hours and delivery charges are samples.", sampleBanner:"Demo data — no real order will be placed.", tryLive:"Try live",
    call:"Call", login:"Login", backMenu:"← Back to menu", yourOrder:"Your order", toPay:"To pay",
    refresh:"Refresh", cancelOrder:"Request cancellation", search:"Search menu", searchPh:"Search dishes…",
    all:"All", veg:"Veg", nonVeg:"Non-veg", vegetarian:"Vegetarian", nonVegetarian:"Non-vegetarian",
    menu:"Menu", poweredBy:"Powered by PlotFarms", restaurantCode:"Restaurant code", aboutUs:"About the restaurant", open:"Open",
    viewCart:"View cart →", yourCart:"Your cart", cartEmpty:"Your cart is empty. Add something tasty from the menu.",
    fulfilment:"Delivery or pickup?", delivery:"Delivery", pickup:"Pickup", when:"When?", asap:"ASAP", schedule:"Schedule",
    address:"Delivery address", houseStreet:"House / street", housePh:"House no., street", landmark:"Landmark",
    landmarkPh:"Near…", area:"Area / locality", pincode:"Pincode", yourDetails:"Your details", name:"Name",
    phone:"Phone", note:"Note for kitchen (optional)", payment:"Payment", cash:"Cash", upi:"UPI",
    cashDelivery:"pay on delivery", cashPickup:"pay at counter", upiDelivery:"pay on delivery", upiPickup:"pay at counter",
    bill:"Bill", loginOtp:"Login with OTP", otpWhy:"Browse freely as a guest. Login with a phone OTP only to place your order.",
    sendOtp:"Send OTP", enterOtp:"Enter OTP", verify:"Verify & login", changePhone:"Change phone number", logout:"Logout",
    breakfast:"Breakfast", lunch:"Lunch", dinner:"Dinner", snacks:"Snacks",
    openNow:"Open now", closed:"Closed", add:"ADD", soldOut:"Sold out today", customisable:"Customisable",
    from:"from", items:"items", item:"item", loadingMenu:"Loading menu…", noDishes:"No dishes match. Try another session or clear the search.",
    retry:"Retry", itemTotal:"Item total", deliveryCharge:"Delivery charge", free:"FREE", gst:"GST",
    cgst:"CGST", sgst:"SGST", igst:"IGST", discount:"Discount", taxesIncluded:"Taxes included in prices",
    placeOrder:"Place order", loginToOrder:"Login with OTP to place order", placing:"Placing order…",
    addForFree:(x)=>`Add ${x} for free delivery`, freeDelivery:"You get free delivery",
    minOrder:(x)=>`Minimum order is ${x}`, quoteNote:"Final bill is confirmed by the restaurant system.",
    chooseSlot:"Please choose a time slot.", needAddress:"Please enter house/street and area for delivery.",
    needPhone:"Please enter a valid 10-digit phone number.", needName:"Please enter your name.",
    cartIsEmpty:"Your cart is empty.", orderPlaced:"Order placed", updatedJustNow:"Updated just now",
    reconnecting:"Reconnecting…", cancelConfirm:"Request cancellation of this order? The restaurant may need to approve it.",
    cancelSent:"Cancellation requested.", today:"Today", tomorrow:"Tomorrow", full:"Full", fewLeft:"Few left",
    available:"Available", noSlots:"No slots available for this date.", loadingSlots:"Loading slots…",
    chooseVariant:"Choose one", addOns:"Add-ons", addToCart:"Add to cart", loggedInAs:(p)=>`Logged in as ${p}`,
    email:"Email for the login code", emailSent:(e)=>`If ${e} is the email saved for this number, the code is on its way. Check spam too. No email? Ask the restaurant to check your saved email.`,
    devOtp:(o)=>`Dev mode OTP: ${o}`, otpSent:"OTP sent. Enter it below.", welcome:"Welcome!",
    closedNote:(s)=>`Ordering is closed right now.${s ? " Next: " + s + "." : ""} You can still browse the menu.`,
    scheduledFor:"Scheduled for", eta:(m)=>`About ${m} min`, orderNo:"Order",
    status_placed:"Placed", status_accepted:"Accepted", status_preparing:"Preparing",
    status_ready:"Ready", status_out_for_delivery:"Out for delivery", status_delivered:"Delivered",
    status_picked_up:"Picked up", status_rejected:"Rejected", status_cancelled:"Cancelled",
    status_scheduled:"Scheduled", status_scheduled_pending_acceptance:"Scheduled — awaiting acceptance",
    status_delivery_failed:"Delivery failed", status_returned:"Returned",
    paymentUnavailable:"That payment method is not enabled for this order type.",
    apiDown:"Could not reach the restaurant system. Please check your connection and try again.",
    priceChanged:(x)=>`The price has changed. The new total is ${x}. Please check the bill and order again.`,
    sessionExpired:"Please log in again to continue.", orderingOff:"Online ordering is off right now. Please call the restaurant.",
    closedNow:"The restaurant is closed right now. You can schedule an order instead.",
    invoice:"Invoice",
    bookTable:"Book a table", howMany:"How many people?", date:"Date", bookNote:"Anything we should know? (optional)",
    bookWhy:"The restaurant confirms your booking.", askTable:"Ask for this table", loginToBook:"Login with OTP to book",
    chooseTime:"Please choose a time.", noTables:"No table is free on this day. Please try another day.",
    bookingAsked:"Booking sent. The restaurant will answer soon.", bookingSure:"Booking confirmed.",
    booking:"Booking", people:"people", cancelBooking:"Cancel booking", acceptTime:"Accept this time",
    cancelBookingConfirm:"Cancel this table booking?",
    booking_requested:"Waiting for the restaurant", booking_counter_proposed:"Another time is offered",
    booking_confirmed:"Confirmed", booking_seated:"Seated", booking_completed:"Finished",
    booking_rejected:"Not possible", booking_cancelled:"Cancelled", booking_expired:"Not answered in time",
    booking_no_show:"Not used",
    payOnline:"Pay online now", payNow:(x)=>`Pay ${x} now`, payWhy:"The restaurant accepts your order once it is paid.",
    testPayment:"Test payment", testPaymentWhy:"No payment company is connected yet. This page stands in for it, and no real money moves.",
    payOk:"Pay (test)", payFail:"Let the payment fail", payFailed:"The payment did not go through. You can try again.",
    paid:"Paid online", refundPending:(x)=>`${x} is on its way back to you`, refundDone:(x)=>`${x} was given back`,
    creditNote:"Credit note",
    choose:(n,a,b)=>`${n}: choose ${a === b ? a : a ? `${a} to ${b}` : `up to ${b}`}`, chooseMissing:(n)=>`Please choose: ${n}`,
    happyHour:(n,p,u)=>`${n}: ${p}% off until ${u}`,
    coupon:"Coupon code", apply:"Apply", points:"Points", usePoints:(n,x)=>`Use ${n} points (${x} off)`,
    havePoints:(n)=>`You have ${n} points`, myPoints:(n)=>`${n} points`,
    pausedNote:(x)=>`The kitchen is very busy. We take new orders again at ${x}.`, pausedLater:"You can still order for a later time.",
    tableTitle:(x)=>`You are at table ${x}`, tableWhy:"Choose your food and send it. The staff confirm it, and you pay at the end.",
    tableSend:"Send order", tableSent:"Sent. The staff will confirm it.", tableBad:"This table code is not valid any more. Please ask the staff.",
    tablePay:"You pay when you leave.", yourName:"Your name (optional)",
    ticket_requested:"Waiting for the staff", ticket_accepted:"Accepted", ticket_preparing:"Being cooked", ticket_ready:"Ready",
    ticket_served:"Served", ticket_rejected:"Not possible", ticket_cancelled:"Cancelled",
    sampleOn:"SAMPLE mode on — demo data only.", liveMode:"Live mode.", remove:"Remove",
    decrease:"Decrease quantity", increase:"Increase quantity" },
  te: { skip:"మెనూకు వెళ్ళండి", testMenu:"పరీక్ష పేజీ: మెనూ, ధరలు, సమయాలు, డెలివరీ చార్జీలు నమూనా మాత్రమే.", sampleBanner:"డెమో డేటా — నిజమైన ఆర్డర్ పెట్టబడదు.", tryLive:"లైవ్ ప్రయత్నించండి",
    call:"కాల్ చేయండి", login:"లాగిన్", backMenu:"← మెనూకు తిరిగి", yourOrder:"మీ ఆర్డర్", toPay:"చెల్లించాల్సింది",
    refresh:"రిఫ్రెష్", cancelOrder:"రద్దు అభ్యర్థించండి", search:"మెనూ వెతకండి", searchPh:"వంటకాలు వెతకండి…",
    all:"అన్నీ", veg:"శాకాహారం", nonVeg:"మాంసాహారం", vegetarian:"శాకాహారం", nonVegetarian:"మాంసాహారం",
    menu:"మెనూ", poweredBy:"PlotFarms ద్వారా", restaurantCode:"రెస్టారెంట్ కోడ్", aboutUs:"రెస్టారెంట్ గురించి", open:"తెరవండి",
    viewCart:"కార్ట్ చూడండి →", yourCart:"మీ కార్ట్", cartEmpty:"మీ కార్ట్ ఖాళీగా ఉంది. మెనూ నుంచి ఏదైనా జోడించండి.",
    fulfilment:"డెలివరీనా, పికప్‌నా?", delivery:"డెలివరీ", pickup:"పికప్", when:"ఎప్పుడు?", asap:"వెంటనే", schedule:"సమయం ఎంచుకోండి",
    address:"డెలివరీ చిరునామా", houseStreet:"ఇల్లు / వీధి", housePh:"ఇంటి నంబరు, వీధి", landmark:"ల్యాండ్‌మార్క్",
    landmarkPh:"దగ్గరలో…", area:"ప్రాంతం", pincode:"పిన్‌కోడ్", yourDetails:"మీ వివరాలు", name:"పేరు",
    phone:"ఫోన్", note:"వంటగదికి గమనిక (ఐచ్ఛికం)", payment:"చెల్లింపు", cash:"నగదు", upi:"UPI",
    cashDelivery:"డెలివరీ సమయంలో చెల్లించండి", cashPickup:"కౌంటర్ వద్ద చెల్లించండి",
    upiDelivery:"డెలివరీ సమయంలో చెల్లించండి", upiPickup:"కౌంటర్ వద్ద చెల్లించండి",
    bill:"బిల్లు", loginOtp:"OTPతో లాగిన్", otpWhy:"అతిథిగా మెనూ చూడండి. ఆర్డర్ పెట్టడానికి మాత్రమే ఫోన్ OTPతో లాగిన్ అవ్వండి.",
    sendOtp:"OTP పంపండి", enterOtp:"OTP నమోదు చేయండి", verify:"ధృవీకరించి లాగిన్ అవ్వండి",
    changePhone:"ఫోన్ నంబరు మార్చండి", logout:"లాగ్ అవుట్",
    breakfast:"అల్పాహారం", lunch:"మధ్యాహ్న భోజనం", dinner:"రాత్రి భోజనం", snacks:"స్నాక్స్",
    openNow:"ఇప్పుడు తెరిచి ఉంది", closed:"మూసివేయబడింది", add:"జోడించు", soldOut:"ఈ రోజు అయిపోయింది",
    customisable:"మీ ఇష్టం ప్రకారం", from:"నుంచి", items:"అంశాలు", item:"అంశం",
    loadingMenu:"మెనూ లోడ్ అవుతోంది…", noDishes:"వంటకాలు కనబడలేదు. మరో సమయం చూడండి లేదా వెతుకులాట తీసేయండి.",
    retry:"మళ్లీ ప్రయత్నించండి", itemTotal:"అంశాల మొత్తం", deliveryCharge:"డెలివరీ ఛార్జీ", free:"ఉచితం", gst:"GST",
    cgst:"CGST", sgst:"SGST", igst:"IGST", discount:"తగ్గింపు", taxesIncluded:"ధరల్లో పన్నులు కలిసి ఉన్నాయి",
    placeOrder:"ఆర్డర్ పెట్టండి", loginToOrder:"ఆర్డర్ కోసం OTPతో లాగిన్ అవ్వండి", placing:"ఆర్డర్ పెడుతోంది…",
    addForFree:(x)=>`ఉచిత డెలివరీ కోసం ${x} జోడించండి`, freeDelivery:"మీకు ఉచిత డెలివరీ",
    minOrder:(x)=>`కనీస ఆర్డర్ ${x}`, quoteNote:"చివరి బిల్లు రెస్టారెంట్ సిస్టమ్ ధృవీకరిస్తుంది.",
    chooseSlot:"దయచేసి సమయం ఎంచుకోండి.", needAddress:"డెలివరీ కోసం ఇల్లు/వీధి, ప్రాంతం నమోదు చేయండి.",
    needPhone:"దయచేసి సరైన 10 అంకెల ఫోన్ నంబరు నమోదు చేయండి.", needName:"దయచేసి మీ పేరు నమోదు చేయండి.",
    cartIsEmpty:"మీ కార్ట్ ఖాళీగా ఉంది.", orderPlaced:"ఆర్డర్ పెట్టబడింది", updatedJustNow:"ఇప్పుడే నవీకరించబడింది",
    reconnecting:"మళ్లీ కనెక్ట్ అవుతోంది…", cancelConfirm:"ఈ ఆర్డర్ రద్దు అభ్యర్థించాలా? రెస్టారెంట్ ఆమోదం అవసరం కావచ్చు.",
    cancelSent:"రద్దు అభ్యర్థించబడింది.", today:"ఈ రోజు", tomorrow:"రేపు", full:"నిండింది", fewLeft:"కొన్నే మిగిలాయి",
    available:"అందుబాటులో ఉంది", noSlots:"ఈ తేదీకి సమయాలు లేవు.", loadingSlots:"సమయాలు లోడ్ అవుతున్నాయి…",
    chooseVariant:"ఒకటి ఎంచుకోండి", addOns:"అదనపు అంశాలు", addToCart:"కార్ట్‌కు జోడించు",
    loggedInAs:(p)=>`${p} గా లాగిన్ అయ్యారు`, email:"లాగిన్ కోడ్ కోసం ఈమెయిల్", emailSent:(e)=>`ఈ నంబర్‌కు ${e} నమోదై ఉంటే కోడ్ వస్తుంది. స్పామ్ కూడా చూడండి. ఈమెయిల్ రాకపోతే రెస్టారెంట్‌ను అడగండి.`,
    devOtp:(o)=>`డెవ్ OTP: ${o}`, otpSent:"OTP పంపబడింది. కింద నమోదు చేయండి.",
    welcome:"స్వాగతం!", closedNote:(s)=>`ఇప్పుడు ఆర్డర్లు మూసివేయబడ్డాయి.${s ? " తదుపరి: " + s + "." : ""} మెనూ చూడవచ్చు.`,
    scheduledFor:"షెడ్యూల్ సమయం", eta:(m)=>`సుమారు ${m} నిమిషాలు`, orderNo:"ఆర్డర్",
    status_placed:"పెట్టబడింది", status_accepted:"అంగీకరించబడింది",
    status_preparing:"తయారవుతోంది", status_ready:"సిద్ధంగా ఉంది", status_out_for_delivery:"డెలివరీకి బయలుదేరింది",
    status_delivered:"డెలివరీ అయింది", status_picked_up:"తీసుకున్నారు", status_rejected:"తిరస్కరించబడింది",
    status_cancelled:"రద్దు చేయబడింది", status_scheduled:"షెడ్యూల్ చేయబడింది",
    status_scheduled_pending_acceptance:"షెడ్యూల్ — అంగీకారం కోసం వేచి ఉంది",
    status_delivery_failed:"డెలివరీ విఫలమైంది", status_returned:"తిరిగి వచ్చింది",
    paymentUnavailable:"ఈ ఆర్డర్ రకానికి ఆ చెల్లింపు విధానం అందుబాటులో లేదు.",
    apiDown:"రెస్టారెంట్ సిస్టమ్‌ను చేరుకోలేకపోయాం. మీ కనెక్షన్ చూసుకుని మళ్లీ ప్రయత్నించండి.",
    priceChanged:(x)=>`ధర మారింది. కొత్త మొత్తం ${x}. బిల్లు చూసి మళ్లీ ఆర్డర్ పెట్టండి.`,
    sessionExpired:"కొనసాగడానికి మళ్లీ లాగిన్ అవ్వండి.", orderingOff:"ఆన్‌లైన్ ఆర్డర్లు ఇప్పుడు ఆపివేయబడ్డాయి. రెస్టారెంట్‌కు కాల్ చేయండి.",
    closedNow:"రెస్టారెంట్ ఇప్పుడు మూసివేయబడింది. బదులుగా సమయం ఎంచుకుని ఆర్డర్ పెట్టవచ్చు.",
    invoice:"ఇన్వాయిస్",
    bookTable:"టేబుల్ బుక్ చేయండి", howMany:"ఎంత మంది?", date:"తేదీ", bookNote:"మాకు చెప్పాల్సింది ఏమైనా ఉందా? (ఐచ్ఛికం)",
    bookWhy:"మీ బుకింగ్‌ను రెస్టారెంట్ ఖాయం చేస్తుంది.", askTable:"ఈ టేబుల్ కావాలి", loginToBook:"బుక్ చేయడానికి OTPతో లాగిన్ అవ్వండి",
    chooseTime:"దయచేసి సమయం ఎంచుకోండి.", noTables:"ఈ రోజు టేబుల్ ఖాళీ లేదు. వేరే రోజు చూడండి.",
    bookingAsked:"బుకింగ్ పంపాం. రెస్టారెంట్ త్వరలో సమాధానం ఇస్తుంది.", bookingSure:"బుకింగ్ ఖాయం అయింది.",
    booking:"బుకింగ్", people:"మంది", cancelBooking:"బుకింగ్ రద్దు", acceptTime:"ఈ సమయం సరే",
    cancelBookingConfirm:"ఈ టేబుల్ బుకింగ్ రద్దు చేయాలా?",
    booking_requested:"రెస్టారెంట్ సమాధానం కోసం", booking_counter_proposed:"వేరే సమయం ఇస్తున్నారు",
    booking_confirmed:"ఖాయం", booking_seated:"కూర్చున్నారు", booking_completed:"ముగిసింది",
    booking_rejected:"కుదరలేదు", booking_cancelled:"రద్దు అయింది", booking_expired:"సమయానికి సమాధానం రాలేదు",
    booking_no_show:"వాడలేదు",
    payOnline:"ఇప్పుడే ఆన్‌లైన్‌లో చెల్లించండి", payNow:(x)=>`${x} ఇప్పుడు చెల్లించండి`, payWhy:"చెల్లించిన తర్వాత రెస్టారెంట్ మీ ఆర్డర్ తీసుకుంటుంది.",
    testPayment:"పరీక్ష చెల్లింపు", testPaymentWhy:"ఇంకా ఏ చెల్లింపు కంపెనీ కనెక్ట్ కాలేదు. ఇది దాని బదులు పరీక్ష పేజీ, నిజమైన డబ్బు కదలదు.",
    payOk:"చెల్లించు (పరీక్ష)", payFail:"చెల్లింపు విఫలం అవ్వాలి", payFailed:"చెల్లింపు పూర్తి కాలేదు. మళ్లీ ప్రయత్నించవచ్చు.",
    paid:"ఆన్‌లైన్‌లో చెల్లించారు", refundPending:(x)=>`${x} మీకు తిరిగి వస్తోంది`, refundDone:(x)=>`${x} తిరిగి ఇచ్చాం`,
    creditNote:"క్రెడిట్ నోట్",
    choose:(n,a,b)=>`${n}: ${a === b ? a : a ? `${a} నుంచి ${b}` : `${b} వరకు`} ఎంచుకోండి`, chooseMissing:(n)=>`దయచేసి ఎంచుకోండి: ${n}`,
    happyHour:(n,p,u)=>`${n}: ${u} వరకు ${p}% తగ్గింపు`,
    coupon:"కూపన్ కోడ్", apply:"వాడండి", points:"పాయింట్లు", usePoints:(n,x)=>`${n} పాయింట్లు వాడండి (${x} తగ్గుతుంది)`,
    havePoints:(n)=>`మీ దగ్గర ${n} పాయింట్లు ఉన్నాయి`, myPoints:(n)=>`${n} పాయింట్లు`,
    pausedNote:(x)=>`వంటగది చాలా బిజీగా ఉంది. ${x} కి మళ్ళీ ఆర్డర్లు తీసుకుంటాం.`, pausedLater:"తర్వాతి సమయానికి ఆర్డర్ పెట్టవచ్చు.",
    tableTitle:(x)=>`మీరు టేబుల్ ${x} దగ్గర ఉన్నారు`, tableWhy:"కావాల్సినవి ఎంచుకుని పంపండి. సిబ్బంది ఖాయం చేస్తారు, చివర్లో చెల్లించండి.",
    tableSend:"ఆర్డర్ పంపండి", tableSent:"పంపాం. సిబ్బంది ఖాయం చేస్తారు.", tableBad:"ఈ టేబుల్ కోడ్ ఇప్పుడు పనిచేయదు. దయచేసి సిబ్బందిని అడగండి.",
    tablePay:"వెళ్ళేటప్పుడు చెల్లించండి.", yourName:"మీ పేరు (ఐచ్ఛికం)",
    ticket_requested:"సిబ్బంది సమాధానం కోసం", ticket_accepted:"అంగీకరించారు", ticket_preparing:"వండుతున్నారు", ticket_ready:"సిద్ధం",
    ticket_served:"వడ్డించారు", ticket_rejected:"కుదరలేదు", ticket_cancelled:"రద్దు అయింది",
    sampleOn:"SAMPLE మోడ్ — డెమో డేటా మాత్రమే.", liveMode:"లైవ్ మోడ్.", remove:"తీసేయండి",
    decrease:"పరిమాణం తగ్గించండి", increase:"పరిమాణం పెంచండి" },
};
const t = (k, ...a) => { const v = I18N[state.lang][k] ?? I18N.en[k] ?? k; return typeof v === "function" ? v(...a) : v; };

const params = new URLSearchParams(location.search);
const pathSlug = location.pathname.match(/^\/r\/([^/]+)/)?.[1];
// The website passes its language on with ?lang=; keep it like a tap on the
// language button, and drop it from the address so a reload cannot undo one.
if (["en", "te"].includes(params.get("lang"))) {
  localStorage.setItem("pf-lang", params.get("lang"));
  params.delete("lang");
  history.replaceState(null, "", location.pathname + (params.size ? `?${params}` : "") + location.hash);
}
const state = {
  tenantSlug: params.get("tenant") || params.get("slug") || (pathSlug && decodeURIComponent(pathSlug)) || "demo-dosa-house",
  lang: localStorage.getItem("pf-lang") || "en",
  sample: params.get("sample") === "1",
  config: null, categories: [], menuSessions: [], session: null, vegFilter: "all", search: "",
  cart: new Map(), // key -> {itemId,variantId,addonIds,qty,name,sub,unitPrice,veg}
  orderType: "delivery", when: "asap", slotDate: null, slot: null, slots: [],
  quote: null, quoteSeq: 0, token: null, customer: null,
  coupon: "", usePoints: false, offers: [],
  // Set when the guest came by the code on a table.
  tableToken: params.get("table"), table: null,
  order: null, pollTimer: null, idempotency: null, placing: false,
};
state.token = localStorage.getItem(`pf-token:${state.tenantSlug}`);
try { state.customer = JSON.parse(localStorage.getItem(`pf-customer:${state.tenantSlug}`) || "null"); } catch { /* ignore */ }

const { api, tool } = createCoreClient({ fetchImpl: (...a) => fetch(...a),
  getToken: () => state.token, isSample: () => state.sample, sampleTool, sampleAuth });

/* ---------- theme seed (contrast-guarded, §19.4) ---------- */
function applySeed(hex) {
  const c = brandColors(hex);
  if (!c) return;
  const root = document.documentElement.style;
  root.setProperty("--color-primary", c.primary);
  root.setProperty("--color-primary-pressed", c.pressed);
  root.setProperty("--color-primary-tint", c.tint);
  document.querySelector('meta[name="theme-color"]').content = c.primary;
}

/* ---------- UI helpers ---------- */
let toastTimer;
function toast(msg) {
  const el = $("#toast");
  // An open dialog covers the rest of the page, and screen readers skip what
  // is outside it: show the message inside the dialog that is in use.
  const open = $$("dialog[open]");
  (open.find((d) => d.contains(document.activeElement)) ?? open.at(-1) ?? document.body).append(el);
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
}
function showError(el, msg) { el.textContent = msg || ""; el.hidden = !msg; }
const errText = (e) => e?.code === "NETWORK" ? t("apiDown")
  : e?.code === "UNAUTHENTICATED" ? t("sessionExpired") : (e?.message || String(e));
function applyI18n() {
  document.documentElement.lang = state.lang;
  $$("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
  $$("[data-i18n-ph]").forEach((el) => { el.placeholder = t(el.dataset.i18nPh); });
  $("#langToggle").textContent = state.lang === "en" ? "తెలుగు" : "English";
  $("#cashHint").textContent = "— " + t(state.orderType === "delivery" ? "cashDelivery" : "cashPickup");
  $("#upiHint").textContent = "— " + t(state.orderType === "delivery" ? "upiDelivery" : "upiPickup");
}
const markHtml = (veg) => `<span class="mark ${veg ? "mark-veg" : "mark-nonveg"}" role="img"
  aria-label="${esc(t(veg ? "vegetarian" : "nonVegetarian"))}" title="${esc(t(veg ? "vegetarian" : "nonVegetarian"))}"></span>`;
const SESSIONS = ["breakfast", "lunch", "dinner", "snacks"];
function sessionLabel(s) { return t(s) !== s ? t(s) : s.replace(/^\w/, (c) => c.toUpperCase()); }
function fmtTime(v) {
  if (!v) return "";
  const d = new Date(v);
  if (!Number.isNaN(d.getTime()))
    return d.toLocaleTimeString(state.lang === "te" ? "te-IN" : "en-IN", { hour: "numeric", minute: "2-digit" });
  const m = String(v).match(/^(\d{1,2}):(\d{2})/); // "07:00:00" menu session times
  if (m) { const h = +m[1]; return `${((h + 11) % 12) + 1}:${m[2]} ${h >= 12 ? "PM" : "AM"}`; }
  return String(v);
}
const fmtDateTime = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? String(v || "")
  : d.toLocaleString(state.lang === "te" ? "te-IN" : "en-IN",
      { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }); };

/* ---------- config + menu ---------- */
async function loadConfig() {
  const d = await tool("get_tenant_config", configPayload(state.tenantSlug));
  state.config = normConfig(d, state.tenantSlug);
  const c = state.config;
  document.title = `${c.name} — ${t("menu")}`;
  $("#restName").textContent = c.name;
  $("#restDesc").textContent = c.description || "";
  $("#logoInitial").textContent = (c.name || "R").trim().charAt(0).toUpperCase();
  if (c.logoUrl) { const img = $("#logoImg"); img.src = c.logoUrl; img.hidden = false; $("#logoInitial").hidden = true;
    img.onerror = () => { img.hidden = true; $("#logoInitial").hidden = false; }; }
  applySeed(c.seed);
  renderMeta(); renderSiteLink();
  if (c.phone) { const b = $("#callBtn"); b.href = `tel:${String(c.phone).replace(/[^\d+]/g, "")}`; b.hidden = false; }
  renderOpenState();
  renderSessionTabs();
  if (!c.deliveryEnabled && c.pickupEnabled) setOrderType("takeaway");
  if (!c.scheduledEnabled) $("#whenSeg [data-when='scheduled']").disabled = true;
  renderPaymentOptions();
  $("#bookTableBtn").hidden = !c.tableBooking;
  $("#testMenuNote").hidden = !c.sampleMenu;
  $("#couponRow").hidden = !c.coupons || !!state.tableToken;
  renderPaused();
}
function renderSiteLink() {
  const a = $("#siteLink");
  a.hidden = state.sample || !state.config?.website;
  a.href = `/site/${encodeURIComponent(state.tenantSlug)}${state.lang === "te" ? "?lang=te" : ""}`;
}
function renderMeta() {
  const c = state.config, meta = [];
  if (!c) return;
  if (c.branchName) meta.push(c.branchName);
  if (c.minOrder) meta.push(`${t("minOrder", inr(c.minOrder))}`);
  if (c.freeAbove) meta.push(`${t("freeDelivery")} ${inr(c.freeAbove)}+`);
  if (c.radiusKm) meta.push(`${c.radiusKm} km`);
  $("#restMeta").textContent = meta.join(" · ");
}
function renderOpenState() {
  const c = state.config; if (!c) return;
  const pill = $("#openPill");
  const open = c.isOpen !== false; // no open flag in backend config: assume open
  pill.textContent = open ? `● ${t("openNow")}` : `● ${t("closed")}`;
  pill.className = "pill " + (open ? "pill-open" : "pill-closed");
  const banner = $("#closedBanner");
  banner.hidden = open;
  if (!open) banner.textContent = t("closedNote", c.nextSessionLabel || "");
}
let pauseTimer;
const pausedNow = () => Date.parse(state.config?.pausedUntil ?? "") > Date.now() && !state.table;
function renderPaused() {
  const on = pausedNow(), until = state.config?.pausedUntil;
  $("#pausedBanner").hidden = !on;
  if (on) $("#pausedBanner").textContent = `${t("pausedNote", fmtTime(until))}${state.config.scheduledEnabled ? ` ${t("pausedLater")}` : ""}`;
  clearTimeout(pauseTimer);
  if (on) pauseTimer = setTimeout(() => { renderPaused(); updatePlaceButton(); }, Math.min(Date.parse(until) - Date.now() + 500, 2 ** 31 - 1));
}
function enabledSessions() {
  // Sessions come from menu_browse (config public.* has none); until the
  // first menu load, fall back to the four standard sessions.
  const fromMenu = state.menuSessions.filter((s) => s.enabled);
  return fromMenu.length ? fromMenu : SESSIONS.map((name) => ({ name, enabled: true }));
}
function guessSession() {
  const guess = mealAt(new Date(), state.config?.timezone);
  const list = enabledSessions();
  return list.some((s) => s.name === guess) ? guess : list[0]?.name;
}
function renderSessionTabs() {
  const list = enabledSessions();
  if (!state.session || !list.some((s) => s.name === state.session)) state.session = guessSession();
  $("#sessionTabs").innerHTML = list.map((s) => `
    <button type="button" role="tab" data-session="${esc(s.name)}"
      aria-selected="${s.name === state.session}">${esc(sessionLabel(s.name))}
      ${s.start ? `<span class="tab-time">${esc(fmtTime(s.start))}–${esc(fmtTime(s.end))}</span>` : ""}
    </button>`).join("");
  $$("#sessionTabs button").forEach((b) => b.onclick = () => {
    state.session = b.dataset.session; renderSessionTabs(); loadMenu();
  });
  const cur = list.find((s) => s.name === state.session);
  $("#sessionNote").textContent = cur?.start
    ? `${sessionLabel(cur.name)} · ${fmtTime(cur.start)}–${fmtTime(cur.end)}` : "";
}
async function loadMenu() {
  const status = $("#menuStatus");
  status.innerHTML = `<div class="skeleton" aria-label="${esc(t("loadingMenu"))}"></div><p class="muted">${esc(t("loadingMenu"))}</p>`;
  try {
    const d = await tool("menu_browse", menuPayload(state.tenantSlug, state.session));
    const menu = normMenu(d);
    state.categories = menu.categories; state.offers = menu.offers;
    for (const c of menu.categories) for (const it of c.items) it.imageUrl ??= state.config?.dishPhotos[it.name] ?? null;
    if (menu.sessions.length) {
      state.menuSessions = menu.sessions;
      const enabled = enabledSessions();
      if (!enabled.some((x) => x.name === state.session)) {
        state.session = guessSession(); renderSessionTabs(); return loadMenu();
      }
      renderSessionTabs();
    }
    status.innerHTML = "";
    renderMenu();
  } catch (e) {
    status.innerHTML = `<div class="error" role="alert">${esc(errText(e))}
      <button type="button" class="link-btn" id="menuRetry">${esc(t("retry"))}</button></div>`;
    $("#menuRetry").onclick = loadMenu;
    $("#menuList").innerHTML = ""; $("#categoryChips").innerHTML = "";
  }
}
function visibleItems(cat) {
  return cat.items.filter((it) =>
    (state.vegFilter === "all" || (state.vegFilter === "veg") === !!it.veg) &&
    (!state.search || (it.name + " " + it.description).toLowerCase().includes(state.search)));
}
function cartQtyForItem(itemId) {
  let n = 0; for (const l of state.cart.values()) if (l.itemId === itemId) n += l.qty; return n;
}
function renderMenu() {
  $("#offerBanner").hidden = !state.offers.length;
  $("#offerBanner").textContent = state.offers.map((o) => t("happyHour", o.name, o.percentBp / 100, fmtTime(o.until))).join(" · ");
  const cats = state.categories.map((c) => ({ ...c, items: visibleItems(c) })).filter((c) => c.items.length);
  $("#categoryChips").innerHTML = cats.map((c) =>
    `<a href="#cat-${esc(c.id)}">${esc(c.name)}</a>`).join("");
  if (!cats.length) { $("#menuList").innerHTML = `<div class="empty-state"><p>${esc(t("noDishes"))}</p></div>`; return; }
  $("#menuList").innerHTML = cats.map((c) => `
    <section class="category" id="cat-${esc(c.id)}" aria-label="${esc(c.name)}">
      <h2>${esc(c.name)}</h2>
      <div class="menu-grid">${c.items.map(itemCard).join("")}</div>
    </section>`).join("");
  $$("#menuList img[data-initial]").forEach((img) => img.addEventListener("error", () => {
    const el = document.createElement("div");
    el.className = "item-thumb item-initial"; el.setAttribute("aria-hidden", "true");
    el.textContent = img.dataset.initial; img.replaceWith(el);
  }));
  // wire actions
  $$("#menuList [data-add]").forEach((b) => b.onclick = () => onAdd(b.dataset.add));
  $$("#menuList [data-dec]").forEach((b) => b.onclick = () => changeSimpleQty(b.dataset.dec, -1));
  $$("#menuList [data-inc]").forEach((b) => b.onclick = () => changeSimpleQty(b.dataset.inc, +1));
}
function findItem(id) {
  for (const c of state.categories) { const it = c.items.find((i) => i.id === id); if (it) return it; }
}
function itemCard(it) {
  const customisable = it.variants.length || it.addons.length;
  const minPrice = it.variants.length ? Math.min(...it.variants.map((v) => v.price)) : it.price;
  // During a happy hour: the normal price, struck through, beside the lower one.
  const list = it.variants.length ? it.variants.find((v) => v.price === minPrice)?.listPrice : it.listPrice;
  const qty = cartQtyForItem(it.id);
  const thumb = it.imageUrl
    ? `<img class="item-thumb" src="${esc(it.imageUrl)}" alt="" loading="lazy" data-initial="${esc(it.name.charAt(0))}">`
    : `<div class="item-thumb item-initial" aria-hidden="true">${esc(it.name.charAt(0))}</div>`;
  let action;
  if (!it.available) action = `<button type="button" class="add-btn" disabled>${esc(t("soldOut"))}</button>`;
  else if (!customisable && qty > 0) action = `<div class="stepper-ctl" role="group" aria-label="${esc(it.name)}">
      <button type="button" data-dec="${esc(it.id)}" aria-label="${esc(t("decrease"))} ${esc(it.name)}">−</button>
      <output aria-live="polite">${qty}</output>
      <button type="button" data-inc="${esc(it.id)}" aria-label="${esc(t("increase"))} ${esc(it.name)}">+</button></div>`;
  else action = `<button type="button" class="add-btn" data-add="${esc(it.id)}"
      aria-label="${esc(t("add"))} ${esc(it.name)}, ${esc(t(it.veg ? "vegetarian" : "nonVegetarian"))}, ${esc(inr(minPrice))}">
      + ${esc(t("add"))}${qty ? ` · ${qty}` : ""}</button>`;
  return `<article class="item-card${it.available ? "" : " sold-out"}">
    ${thumb}
    <div class="item-main">
      <div class="item-name">${markHtml(it.veg)}<span>${esc(it.name)}</span></div>
      ${it.description ? `<p class="item-desc">${esc(it.description)}</p>` : ""}
      <div class="item-foot">
        <span class="price">${it.variants.length ? `<span class="from">${esc(t("from"))}</span> ` : ""}${list ? `<s class="muted">${esc(inr(list))}</s> ` : ""}${esc(inr(minPrice))}</span>
        ${customisable && it.available ? `<span class="hint">${esc(t("customisable"))}</span>` : ""}
        ${action}
      </div>
    </div></article>`;
}

/* ---------- cart ---------- */
const lineKey = (itemId, variantId, addonIds) => [itemId, variantId || "", [...addonIds].sort().join(",")].join("|");
function addToCart(item, variant, addons, qty) {
  const addonIds = addons.map((a) => a.id);
  const key = lineKey(item.id, variant?.id, addonIds);
  const unit = (variant ? variant.price : item.price) + addons.reduce((s, a) => s + a.price, 0);
  const existing = state.cart.get(key);
  if (existing) existing.qty += qty;
  else state.cart.set(key, { key, itemId: item.id, variantId: variant?.id || undefined,
    addonIds, qty, name: item.name, veg: item.veg, unitPrice: unit,
    sub: [variant?.name, ...addons.map((a) => a.name)].filter(Boolean).join(" · ") });
  afterCartChange();
}
function onAdd(itemId) {
  const it = findItem(itemId); if (!it) return;
  if (it.variants.length || it.addons.length) openItemDialog(it);
  else addToCart(it, null, [], 1);
}
function changeSimpleQty(itemId, delta) {
  const it = findItem(itemId); if (!it) return;
  const key = lineKey(itemId, undefined, []);
  const line = state.cart.get(key);
  if (!line && delta > 0) return addToCart(it, null, [], 1);
  if (line) { line.qty += delta; if (line.qty <= 0) state.cart.delete(key); }
  afterCartChange();
}
function cartCount() { let n = 0; for (const l of state.cart.values()) n += l.qty; return n; }
function cartLocalTotal() { let s = 0; for (const l of state.cart.values()) s += l.qty * l.unitPrice; return s; }
function afterCartChange() {
  state.idempotency = null; // payload changed -> new checkout key
  renderMenu(); renderCartBar(); renderCartLines(); refreshQuote();
}
function renderCartBar() {
  const n = cartCount(), bar = $("#cartBar");
  bar.hidden = n === 0 || !$("#trackingView").hidden;
  if (n) $("#cartBarText").textContent =
    `${n} ${t(n === 1 ? "item" : "items")} · ${inr(state.quote?.total ?? cartLocalTotal())}`;
}
function renderCartLines() {
  const lines = [...state.cart.values()];
  $("#cartEmpty").hidden = lines.length > 0;
  $("#checkoutForm").style.display = lines.length ? "" : "none";
  $("#cartLines").innerHTML = lines.map((l) => `
    <div class="cart-line">
      ${markHtml(l.veg)}
      <div class="cart-line-main">
        <div><strong>${esc(l.name)}</strong></div>
        ${l.sub ? `<div class="sub">${esc(l.sub)}</div>` : ""}
        <div class="sub">${esc(inr(l.unitPrice))}</div>
      </div>
      <div class="stepper-ctl" role="group" aria-label="${esc(l.name)}">
        <button type="button" data-line-dec="${esc(l.key)}" aria-label="${esc(t("decrease"))}">−</button>
        <output aria-live="polite">${l.qty}</output>
        <button type="button" data-line-inc="${esc(l.key)}" aria-label="${esc(t("increase"))}">+</button>
      </div>
      <strong class="price">${esc(inr(l.qty * l.unitPrice))}</strong>
    </div>`).join("");
  const bump = (key, d) => { const l = state.cart.get(key); if (!l) return;
    l.qty += d; if (l.qty <= 0) state.cart.delete(key); afterCartChange(); };
  $$("#cartLines [data-line-dec]").forEach((b) => b.onclick = () => bump(b.dataset.lineDec, -1));
  $$("#cartLines [data-line-inc]").forEach((b) => b.onclick = () => bump(b.dataset.lineInc, +1));
  updatePlaceButton();
}
const cartPayloadLines = (note) => cartLines([...state.cart.values()], note);

let quoteTimer;
function refreshQuote() {
  clearTimeout(quoteTimer);
  if (!state.cart.size) { state.quote = null; renderBill(); return; }
  quoteTimer = setTimeout(async () => {
    const seq = ++state.quoteSeq;
    try {
      const d = state.table
        ? await tool("table_guest_order", tableOrderPayload({ tenantSlug: state.tenantSlug, table: state.tableToken, lines: cartPayloadLines(), preview: true }))
        : await tool("cart_quote", cartQuotePayload({ tenantSlug: state.tenantSlug,
          branchId: state.config?.branchId, lines: cartPayloadLines(), orderType: state.orderType,
          couponCode: state.config?.coupons ? state.coupon : "", usePoints: state.usePoints }));
      if (seq !== state.quoteSeq) return;
      state.quote = normQuote(d);
      showError($("#quoteError"), "");
      showError($("#couponError"), state.quote.couponError);
      if (state.quote.couponError) state.coupon = "";
    } catch (e) {
      if (seq !== state.quoteSeq) return;
      state.quote = null;
      showError($("#quoteError"), errText(e));
    }
    renderBill(); renderCartBar(); updatePlaceButton();
  }, 250);
  renderBill();
}
function renderBill() {
  const q = state.quote, local = cartLocalTotal();
  const rows = [];
  const itemTotal = q?.itemTotal ?? local;
  // With a discount, first what the dishes cost and then what comes off.
  rows.push([t("itemTotal"), inr(q?.discount ? q.subtotalBeforeDiscount ?? itemTotal : itemTotal)]);
  if (q?.discountParts?.length) {
    for (const p of q.discountParts) rows.push([p.kind === "staff" ? t("discount") : `${t(p.kind)}${p.kind === "coupon" ? ` ${p.label}` : ""}`, "−" + inr(p.amount)]);
  } else if (q?.discount) rows.push([t("discount"), "−" + inr(q.discount)]);
  const points = q?.loyalty;
  $("#pointsRow").hidden = !points || (!points.usable && !state.usePoints);
  if (points) $("#pointsText").textContent = t("usePoints", points.usable, inr(points.amount));
  const gstEnabled = q?.gstEnabled ?? state.config?.gstEnabled;
  const incl = q?.pricesIncludeTax ?? state.config?.pricesIncludeTax;
  if (gstEnabled !== false) {
    if (q?.cgst !== undefined || q?.sgst !== undefined) {
      if (q.cgst) rows.push([`${t("cgst")}${incl ? " (" + t("taxesIncluded") + ")" : ""}`, inr(q.cgst)]);
      if (q.sgst) rows.push([`${t("sgst")}${incl ? " (" + t("taxesIncluded") + ")" : ""}`, inr(q.sgst)]);
    } else if (q?.igst) rows.push([t("igst"), inr(q.igst)]);
    else if (q?.gst) rows.push([`${t("gst")}${incl ? " (" + t("taxesIncluded") + ")" : ""}`, inr(q.gst)]);
  }
  if (state.orderType === "delivery" && !state.table) {
    const dc = q?.deliveryCharge ?? state.config?.deliveryCharge;
    rows.push([t("deliveryCharge"),
      dc === 0 ? `<span class="free">${esc(t("free"))}</span>` : dc !== undefined ? inr(dc) : "—"]);
  }
  const total = q?.total ?? local;
  $("#billLines").innerHTML = rows.map(([k, v]) =>
    `<div class="bill-row"><span>${esc(k)}</span><span>${v}</span></div>`).join("")
    + `<div class="bill-row total"><span>${esc(t("toPay"))}</span><span>${esc(inr(total))}</span></div>`
    + (q ? "" : `<p class="muted small">${esc(t("quoteNote"))}</p>`);
  // free-delivery progress
  const freeAbove = state.config?.freeAbove;
  const gap = q?.freeDeliveryApplied ? 0
    : freeAbove ? Math.max(0, freeAbove - itemTotal) : undefined;
  const note = $("#freeDeliveryNote"), prog = $("#freeProgress");
  if (state.orderType === "delivery" && freeAbove && !state.table) {
    prog.hidden = false;
    $("#freeProgressBar").style.width = Math.min(100, (itemTotal / freeAbove) * 100) + "%";
    note.textContent = gap > 0 ? t("addForFree", inr(gap)) : t("freeDelivery");
  } else { prog.hidden = true; note.textContent = ""; }
  const min = state.config?.minOrder;
  if (state.orderType === "delivery" && !state.table && min && itemTotal < min)
    note.textContent = `${t("minOrder", inr(min))}. ${note.textContent}`;
}
function updatePlaceButton() {
  const btn = $("#placeOrderBtn");
  const total = state.quote?.total ?? cartLocalTotal();
  if (state.table) {
    btn.disabled = state.placing || !state.cart.size;
    btn.textContent = state.placing ? t("placing") : `${t("tableSend")} · ${inr(total)}`;
    $("#loginHint").textContent = t("tablePay");
    return;
  }
  const off = state.config?.webOrdering === false || (pausedNow() && state.when !== "scheduled");
  btn.disabled = state.placing || !state.cart.size || state.config?.isOpen === false || off;
  btn.textContent = state.placing ? t("placing")
    : `${state.token ? t("placeOrder") : t("loginToOrder")} · ${inr(total)}`;
  $("#loginHint").textContent = state.config?.webOrdering !== false && off ? t("pausedNote", fmtTime(state.config.pausedUntil))
    : off ? t("orderingOff") : state.token
    ? t("loggedInAs", state.customer?.phone || state.customer?.name || "")
    : t("otpWhy");
}

/* ---------- customise sheet ---------- */
let dialogItem = null, dialogQty = 1;
function openItemDialog(it) {
  dialogItem = it; dialogQty = 1;
  $("#itemDialogName").innerHTML = `${markHtml(it.veg)} ${esc(it.name)}`;
  const body = $("#itemDialogBody");
  body.innerHTML = `
    ${it.description ? `<p class="muted">${esc(it.description)}</p>` : ""}
    ${it.variants.length ? `<div class="option-group"><h3>${esc(t("chooseVariant"))}</h3>
      ${it.variants.map((v, i) => `<label class="radio-row">
        <input type="radio" name="variant" value="${esc(v.id)}" ${i === 0 ? "checked" : ""} ${v.available ? "" : "disabled"}>
        <span>${esc(v.name)}</span><span class="price" style="margin-left:auto">${esc(inr(v.price))}</span></label>`).join("")}
      </div>` : ""}
    ${it.choices.map((c) => `<div class="option-group"><h3>${esc(t("choose", c.name, c.min, c.max))}</h3>
      ${it.addons.filter((a) => a.choiceId === c.id).map((a) => `<label class="radio-row">
        <input type="${c.min === 1 && c.max === 1 ? "radio" : "checkbox"}" name="${c.min === 1 && c.max === 1 ? `choice-${esc(c.id)}` : "addon"}" data-option value="${esc(a.id)}" ${a.available ? "" : "disabled"}>
        <span>${esc(a.name)}</span>${a.price ? `<span class="price" style="margin-left:auto">+${esc(inr(a.price))}</span>` : ""}</label>`).join("")}
      </div>`).join("")}
    ${it.addons.some((a) => !a.choiceId) ? `<div class="option-group"><h3>${esc(t("addOns"))}</h3>
      ${it.addons.filter((a) => !a.choiceId).map((a) => `<label class="radio-row">
        <input type="checkbox" name="addon" data-option value="${esc(a.id)}" ${a.available ? "" : "disabled"}>
        <span>${esc(a.name)}</span><span class="price" style="margin-left:auto">+${esc(inr(a.price))}</span></label>`).join("")}
      </div>` : ""}
    <p id="choiceError" class="error" role="alert" hidden></p>`;
  const update = () => {
    $("#itemQtyOut").textContent = dialogQty;
    const v = it.variants.find((x) => x.id === $("input[name=variant]:checked", body)?.value);
    const addons = $$("input[data-option]:checked", body).map((c) => it.addons.find((a) => a.id === c.value)).filter(Boolean);
    const unit = (v ? v.price : it.price) + addons.reduce((s, a) => s + a.price, 0);
    $("#itemAddBtn").textContent = `${t("addToCart")} · ${inr(unit * dialogQty)}`;
  };
  body.onchange = update; update();
  $("#itemQtyMinus").onclick = () => { dialogQty = Math.max(1, dialogQty - 1); update(); };
  $("#itemQtyPlus").onclick = () => { dialogQty = Math.min(99, dialogQty + 1); update(); };
  $("#itemDialog").showModal();
}
$("#itemForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const it = dialogItem; if (!it) return;
  const body = $("#itemDialogBody");
  const v = it.variants.find((x) => x.id === $("input[name=variant]:checked", body)?.value) || null;
  const addons = $$("input[data-option]:checked", body).map((c) => it.addons.find((a) => a.id === c.value)).filter(Boolean);
  const missing = missingChoice(it, addons);
  if (missing) { showError($("#choiceError"), t("chooseMissing", t("choose", missing.name, missing.min, missing.max))); $("#choiceError").scrollIntoView({ block: "center" }); return; }
  addToCart(it, v, addons, dialogQty);
  $("#itemDialog").close();
  toast(`${it.name} · ${t("addToCart")}`);
});

/* ---------- order type / payment / slots ---------- */
function renderPaymentOptions() {
  // Disable choices whose backend paymentMethod is not in
  // config public.payment_methods for the current orderType.
  const methods = state.config?.paymentMethods;
  $("#onlineRow").hidden = !state.config?.onlinePayment;
  for (const choice of ["cash", "upi", "online"]) {
    const input = $(`#checkoutForm input[name=paymentChoice][value=${choice}]`);
    if (!input) continue;
    input.disabled = !paymentChoiceEnabled(state.orderType, choice, methods);
    input.closest(".radio-row").classList.toggle("disabled", input.disabled);
    if (input.disabled && input.checked) {
      const other = $(`#checkoutForm input[name=paymentChoice]:not(:disabled)`);
      if (other) other.checked = true;
    }
  }
}
function setOrderType(orderType) {
  state.orderType = orderType; state.idempotency = null;
  $$("#fulfilmentSeg button").forEach((b) =>
    b.setAttribute("aria-pressed", String(b.dataset.orderType === orderType)));
  $("#addressFields").hidden = orderType !== "delivery";
  applyI18n(); renderPaymentOptions(); refreshQuote();
  if (state.when === "scheduled") loadSlots();
}
function setWhen(w) {
  state.when = w; state.idempotency = null; updatePlaceButton();
  $$("#whenSeg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.when === w)));
  $("#slotPicker").hidden = w !== "scheduled";
  if (w === "scheduled") { renderDateChips(); loadSlots(); }
}
const dateStr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function renderDateChips() {
  const days = [0, 1, 2].map((n) => { const d = new Date(); d.setDate(d.getDate() + n); return d; });
  if (!state.slotDate) state.slotDate = dateStr(days[0]);
  $("#dateChips").innerHTML = days.map((d, i) => {
    const ds = dateStr(d);
    const label = i === 0 ? t("today") : i === 1 ? t("tomorrow")
      : d.toLocaleDateString(state.lang === "te" ? "te-IN" : "en-IN", { weekday: "short", day: "numeric", month: "short" });
    return `<button type="button" data-date="${ds}" aria-pressed="${ds === state.slotDate}">${esc(label)}</button>`;
  }).join("");
  $$("#dateChips button").forEach((b) => b.onclick = () => {
    state.slotDate = b.dataset.date; state.slot = null; renderDateChips(); loadSlots();
  });
}
async function loadSlots() {
  const grid = $("#slotGrid");
  grid.innerHTML = `<p class="muted">${esc(t("loadingSlots"))}</p>`;
  showError($("#slotError"), "");
  try {
    // Backend has no date input: it returns all future open slots, so the
    // selected date chip filters client-side (slotsForDate).
    const d = await tool("get_available_slots",
      slotsPayload(state.tenantSlug, state.config?.branchId));
    state.slots = slotsForDate((d.slots ?? []).map(normSlot), state.slotDate);
    if (!state.slots.length) { grid.innerHTML = `<p class="muted">${esc(t("noSlots"))}</p>`; return; }
    grid.innerHTML = state.slots.map((s) => {
      const stateLabel = !s.bookable ? t("full")
        : s.remaining !== undefined && s.remaining <= 3 ? t("fewLeft") : t("available");
      return `<button type="button" data-slot="${esc(s.id)}" ${s.bookable ? "" : "disabled"}
        aria-pressed="${state.slot?.id === s.id}">${esc(fmtTime(s.start))}${s.end ? "–" + esc(fmtTime(s.end)) : ""}
        <small>${esc(s.session ? sessionLabel(s.session) + " · " : "")}${esc(stateLabel)}</small></button>`;
    }).join("");
    $$("#slotGrid button[data-slot]").forEach((b) => b.onclick = () => {
      state.slot = state.slots.find((s) => s.id === b.dataset.slot) || null;
      state.idempotency = null; loadSlotsRenderOnly();
    });
  } catch (e) { grid.innerHTML = ""; showError($("#slotError"), errText(e)); }
}
function loadSlotsRenderOnly() {
  $$("#slotGrid button[data-slot]").forEach((b) =>
    b.setAttribute("aria-pressed", String(state.slot?.id === b.dataset.slot)));
}

/* ---------- auth (OTP) ---------- */
function renderAuth() {
  const logged = !!state.token;
  $("#authBtn").textContent = logged ? (state.customer?.name || state.customer?.phone || t("login")) : t("login");
  $("#loggedInBox").hidden = !logged;
  $("#otpRequestForm").hidden = logged;
  const byEmail = state.config?.loginCodeSender === "email";
  $("#otpEmailRow").hidden = !byEmail;
  const emailInput = $("#otpRequestForm input[name=email]");
  emailInput.disabled = !byEmail; emailInput.required = byEmail;
  const phoneInput = $("#checkoutForm input[name=customerPhone]");
  if (logged && !phoneInput.value) phoneInput.value = state.customer?.phone ?? "";
  if (logged) $("#loggedInText").textContent = t("loggedInAs", state.customer?.phone || state.customer?.name || "");
  // Staff console: manual phone/walk-in order entry for owner/manager/
  // cashier only (backend tool enforces the same gate).
  const front = logged && canTakeManualOrders(state.customer?.role);
  $("#takeOrderBtn").hidden = !front;
  $("#menuFileBtn").hidden = !(logged && state.customer?.role === "owner" && state.config?.menuImport);
  $("#chatsBtn").hidden = !front;
  if (!logged) closeChats();
  updatePlaceButton();
}
let otpPhone = "";
$("#otpRequestForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  otpPhone = new FormData(e.target).get("phone").toString().replace(/[^\d+]/g, "");
  const email = (new FormData(e.target).get("email") ?? "").toString().trim();
  showError($("#authError"), "");
  try {
    const d = await api("/api/auth/otp/request", otpRequestPayload(otpPhone, state.tenantSlug, email));
    const sentNote = $("#otpSentNote");
    sentNote.hidden = !email; sentNote.textContent = email ? t("emailSent", email) : "";
    $("#otpRequestForm").hidden = true; $("#otpVerifyForm").hidden = false;
    const dev = d?.devOtp;
    const note = $("#devOtpNote");
    note.hidden = !dev; if (dev) note.textContent = t("devOtp", dev);
    toast(t("otpSent"));
    $("#otpVerifyForm input[name=code]").focus();
  } catch (err) { showError($("#authError"), errText(err)); }
});
$("#otpBack").onclick = () => { $("#otpVerifyForm").hidden = true; $("#otpRequestForm").hidden = false; };
$("#otpVerifyForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = new FormData(e.target).get("code").toString().trim();
  showError($("#authError"), "");
  try {
    // Backend field is `code`; response has no customer object, only ids/role.
    const d = await api("/api/auth/otp/verify", otpVerifyPayload(otpPhone, code, state.tenantSlug));
    state.token = d?.token;
    state.customer = { phone: otpPhone, role: d?.role,
      customerId: d?.customerId, actorId: d?.actorId, branchId: d?.branchId };
    if (!state.token) throw new ApiError("Login succeeded but no token was returned.");
    localStorage.setItem(`pf-token:${state.tenantSlug}`, state.token);
    localStorage.setItem(`pf-customer:${state.tenantSlug}`, JSON.stringify(state.customer));
    renderAuth(); $("#authDialog").close(); toast(t("welcome"));
    if ($("#bookDialog").open) showMyBookings();
    else if (state.cart.size && !$("#cartDialog").open) $("#cartDialog").showModal();
  } catch (err) { showError($("#authError"), errText(err)); }
});
function clearLogin() {
  state.token = null; state.customer = null;
  localStorage.removeItem(`pf-token:${state.tenantSlug}`);
  localStorage.removeItem(`pf-customer:${state.tenantSlug}`);
}
$("#logoutBtn").onclick = () => {
  clearLogin(); forgetOrder();
  $("#otpVerifyForm").hidden = true; renderAuth(); $("#authDialog").close();
};
$("#authBtn").onclick = () => { renderAuth(); $("#authDialog").showModal(); };

/* ---------- checkout ---------- */
function newIdempotencyKey() {
  return crypto.randomUUID ? crypto.randomUUID()
    : `web-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}
$("#checkoutForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("#checkoutError"); showError(err, "");
  if (!state.cart.size) return showError(err, t("cartIsEmpty"));
  if (state.table) return sendTableOrder(new FormData(e.target));
  if (!state.token) { $("#cartDialog").close(); renderAuth(); $("#authDialog").showModal(); return; }
  const fd = new FormData(e.target);
  const name = String(fd.get("customerName") || "").trim();
  const phone = String(fd.get("customerPhone") || state.customer?.phone || "").replace(/[^\d+]/g, "");
  if (!name) return showError(err, t("needName"));
  if (phone.replace(/\D/g, "").length < 10) return showError(err, t("needPhone"));
  let address;
  if (state.orderType === "delivery") {
    // Backend address snapshot: { line1, line2, city, pincode, landmark }.
    address = { line1: String(fd.get("line1") || "").trim(),
      landmark: String(fd.get("landmark") || "").trim() || null,
      city: String(fd.get("area") || "").trim(),
      pincode: String(fd.get("pincode") || "").trim() || null };
    if (!address.line1 || !address.city) return showError(err, t("needAddress"));
  }
  if (state.when === "scheduled" && !state.slot) return showError(err, t("chooseSlot"));
  const paymentMethod = paymentMethodFor(state.orderType,
    String(fd.get("paymentChoice") || "cash"), state.config?.paymentMethods);
  if (!paymentMethod) return showError(err, t("paymentUnavailable"));
  // One idempotency key per checkout attempt-set: reused on retry of the same
  // payload, regenerated whenever cart/orderType/slot changes (see handlers).
  if (!state.idempotency) state.idempotency = newIdempotencyKey();
  const body = orderPlacePayload({
    lines: cartPayloadLines(String(fd.get("note") || "").trim() || undefined),
    orderType: state.orderType, paymentMethod, address, customerName: name,
    slotId: state.when === "scheduled" ? state.slot?.id : undefined,
    idempotencyKey: state.idempotency, expectedTotalPaise: state.quote?.totalPaise,
    couponCode: state.config?.coupons ? state.coupon : "", usePoints: state.usePoints });
  state.placing = true; updatePlaceButton();
  try {
    const d = await tool("order_place", body);
    state.order = normOrder(d);
    state.cart.clear(); state.idempotency = null; state.quote = null;
    state.coupon = ""; state.usePoints = false; $("#couponInput").value = ""; $("#usePoints").checked = false;
    $("#cartDialog").close();
    renderMenu(); renderCartBar(); renderCartLines();
    rememberOrder();
    toast(`${t("orderPlaced")}${state.order.number ? " · " + state.order.number : ""}`);
    showTracking();
    if (state.order.payNow) startPayment();
  } catch (ex) {
    // Keep state.idempotency: a retry of this same checkout must not duplicate.
    if (ex.code === "PRICE_CHANGED") {
      showError(err, t("priceChanged", inr((ex.details?.totalPaise ?? 0) / 100)));
      await loadMenu(); refreshQuote();
    } else if (ex.code === "UNAUTHENTICATED") {
      // Expired login: keep the cart, ask for the OTP again.
      clearLogin(); $("#cartDialog").close(); renderAuth();
      showError($("#authError"), t("sessionExpired")); $("#authDialog").showModal();
    } else if (ex.code === "ORDERS_PAUSED") {
      state.config.pausedUntil = ex.details?.pausedUntil ?? null; renderPaused(); showError(err, t("pausedNote", fmtTime(ex.details?.pausedUntil)));
    } else if (ex.code === "COUPON_INVALID") {
      showError(err, errText(ex)); refreshQuote();
    } else if (ex.code === "SESSION_CLOSED" && state.config?.scheduledEnabled) {
      showError(err, t("closedNow"));
    } else showError(err, errText(ex));
  } finally { state.placing = false; updatePlaceButton(); }
});


/* ---------- coupon and points ---------- */
$("#couponApply").onclick = () => { state.coupon = $("#couponInput").value.trim().toUpperCase(); state.idempotency = null; showError($("#couponError"), ""); refreshQuote(); };
$("#couponInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("#couponApply").click(); } });
$("#usePoints").onchange = (e) => { state.usePoints = e.target.checked; state.idempotency = null; refreshQuote(); };

/* ---------- ordering at a table (?table=, from the code on it) ---------- */
// No login: whoever sits there asks, and the staff accept or refuse.
const ticketKey = () => `pf-table:${state.tenantSlug}:${state.tableToken}`;
const myTickets = () => { try { return JSON.parse(localStorage.getItem(ticketKey()) || "[]"); } catch { return []; } };
let tableTimer;
async function openTable() {
  if (!state.tableToken || state.sample) return;
  const box = $("#tableBanner"); box.hidden = false;
  try {
    const { tableName } = await tool("table_guest_info", { tenantSlug: state.tenantSlug, table: state.tableToken });
    state.table = tableName;
  } catch (e) { box.textContent = e.code === "NETWORK" ? errText(e) : t("tableBad"); state.table = null; return; }
  for (const el of $$("#checkoutForm [data-not-table]")) el.hidden = true;
  $("#addressFields").hidden = true;
  $("#bookTableBtn").hidden = true;
  renderTable(); pollTable();
}
function renderTable() {
  $("#tableBanner").innerHTML = `<strong>${esc(t("tableTitle", state.table))}</strong><br>${esc(t("tableWhy"))}`;
  updatePlaceButton();
}
async function pollTable() {
  clearTimeout(tableTimer);
  const ids = myTickets().slice(-20);
  if (!ids.length) { $("#tableTickets").innerHTML = ""; return; }
  try {
    const { requests } = await tool("table_guest_status", { tenantSlug: state.tenantSlug, table: state.tableToken, ticketIds: ids });
    $("#tableTickets").innerHTML = requests.map((r) => `<div class="card booking"><strong>${esc(t(`ticket_${r.state}`))}</strong>
      <p>${r.items.map((i) => `${i.qty} × ${esc(i.name)}${i.variantName ? ` (${esc(i.variantName)})` : ""}`).join(", ")} · ${esc(inr((r.totalPaise ?? 0) / 100))}</p>
      ${r.reason ? `<p class="muted">${esc(r.reason)}</p>` : ""}</div>`).join("");
    if (!requests.some((r) => ["requested", "accepted", "preparing", "ready"].includes(r.state))) return;
  } catch { /* the next try will tell */ }
  tableTimer = setTimeout(pollTable, 8000);
}
async function sendTableOrder(fd) {
  const err = $("#checkoutError");
  state.idempotency ||= newIdempotencyKey();
  state.placing = true; updatePlaceButton();
  try {
    const d = await tool("table_guest_order", tableOrderPayload({ tenantSlug: state.tenantSlug, table: state.tableToken, lines: cartPayloadLines(),
      name: String(fd.get("customerName") || "").trim(), note: String(fd.get("note") || "").trim(),
      idempotencyKey: state.idempotency, expectedTotalPaise: state.quote?.totalPaise }));
    localStorage.setItem(ticketKey(), JSON.stringify([...new Set([...myTickets(), d.ticketId])].slice(-20)));
    state.cart.clear(); state.idempotency = null; state.quote = null;
    $("#cartDialog").close(); renderMenu(); renderCartBar(); renderCartLines();
    toast(t("tableSent")); window.scrollTo({ top: 0 }); pollTable();
  } catch (ex) {
    showError(err, ex.code === "PRICE_CHANGED" ? t("priceChanged", inr((ex.details?.totalPaise ?? 0) / 100)) : errText(ex));
    if (ex.code === "PRICE_CHANGED") { await loadMenu(); refreshQuote(); }
  } finally { state.placing = false; updatePlaceButton(); }
}

/* ---------- staff: the menu as a spreadsheet file (owner) ---------- */
let menuCsv = null;
$("#menuFileBtn").onclick = () => { menuCsv = null; $("#menuFileInput").value = ""; $("#menuFileResult").innerHTML = ""; $("#menuFileApply").hidden = true;
  showError($("#menuFileError"), ""); $("#menuFileDialog").showModal(); };
$("#menuFileSave").onclick = async () => {
  try {
    const f = await tool("menu_export", {});
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([f.content], { type: "text/csv" })); a.download = f.filename; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } catch (e) { showError($("#menuFileError"), errText(e)); }
};
async function runMenuFile(apply) {
  showError($("#menuFileError"), "");
  try {
    const r = await tool("menu_import", { csv: menuCsv, ...(apply ? { apply: true } : {}) });
    if (r.applied) { toast(`Menu changed: ${r.added.length} new, ${r.changed.length} changed.`); $("#menuFileDialog").close(); return loadMenu(); }
    const list = (title, rows) => (rows.length ? `<h3>${esc(title)}</h3><ul>${rows.slice(0, 200).map((x) => `<li>${x}</li>`).join("")}</ul>` : "");
    $("#menuFileResult").innerHTML = list("Correct these lines first", r.errors.map((x) => `Line ${x.line}${x.name ? ` (${esc(x.name)})` : ""}: ${esc(x.problem)}`))
      + list(`New dishes: ${r.added.length}`, r.added.map((x) => `${esc(x.name)} · ${esc(inr(x.pricePaise / 100))}`))
      + list(`Changed dishes: ${r.changed.length}`, r.changed.map((x) => `${esc(x.name)}: ${x.fields.map((f) => `${esc(f.field)} ${esc(f.from || "–")} → ${esc(f.to || "–")}`).join("; ")}`))
      + `<p class="muted">${r.same} dishes stay as they are.${r.notInFile.length ? ` ${r.notInFile.length} dishes are not in the file and also stay.` : ""}${
        r.choicesOff ? " The choices only become required once \"Required choices\" is switched on in the staff app." : ""}${
        r.ignoredColumns.length ? ` Unknown columns: ${esc(r.ignoredColumns.join(", "))}.` : ""}</p>`;
    $("#menuFileApply").hidden = r.errors.length > 0 || !(r.added.length + r.changed.length);
  } catch (e) { $("#menuFileApply").hidden = true; showError($("#menuFileError"), errText(e)); }
}
$("#menuFileInput").addEventListener("change", async (e) => {
  const file = e.target.files[0]; if (!file) return;
  menuCsv = await file.text(); runMenuFile(false);
});
$("#menuFileApply").onclick = () => runMenuFile(true);

/* ---------- staff manual order entry (phone / walk-in) ---------- */
// Owner/manager/cashier only. Items/variants/add-ons from the loaded menu
// (selling prices shown; bought price is never in this UI or payload).
// Bill is the server cart_quote; submit is order_manual_create with one
// idempotency key per entry form, so a double-tap/retry cannot duplicate.
// Confirming is the acceptance: ASAP -> accepted + KOT, scheduled ->
// scheduled. Walk-in takeaway name/phone optional; owner picks branch,
// manager/cashier stay on their assigned branch.
let manualIdempotency = null;
let manualPlacing = false;

function manualLines() {
  const lines = [];
  $$("#manualItems [data-manual-item]").forEach((row) => {
    const qty = Number($("input[name=qty]", row)?.value || 0);
    if (!qty) return;
    const variantId = $("select[name=variant]", row)?.value || undefined;
    const addonIds = $$("input[name=addon]:checked", row).map((c) => c.value);
    lines.push({ itemId: row.dataset.manualItem, qty,
      ...(variantId ? { variantId } : {}),
      ...(addonIds.length ? { addonIds } : {}) });
  });
  return lines;
}

function manualBranchId() {
  // Owner chooses; manager/cashier are bound to their assigned branch.
  if (state.customer?.role === "owner") {
    return $("#manualBranch")?.value || state.config?.branchId;
  }
  return state.customer?.branchId || state.config?.branchId;
}
function syncManualCustomerRequired() {
  const entry = $("#manualEntry")?.value || "phone";
  const required = manualCustomerRequired(entry, $("#manualOrderType").value);
  for (const id of ["#manualCustomerName", "#manualCustomerPhone"]) {
    const el = $(id);
    if (el) el.required = required;
  }
  const hint = $("#manualCustomerHint");
  if (hint) hint.hidden = required;
}
async function loadManualSlots() {
  const slotSel = $("#manualSlot");
  slotSel.innerHTML = `<option value="">ASAP</option>`;
  try {
    const d = await tool("get_available_slots",
      slotsPayload(state.tenantSlug, manualBranchId()));
    for (const s of (d.slots ?? []).map(normSlot).filter((x) => x.bookable)) {
      const opt = document.createElement("option");
      opt.value = s.id;
      opt.textContent = `${fmtDateTime(s.start)}${s.session ? " · " + sessionLabel(s.session) : ""}`;
      slotSel.append(opt);
    }
  } catch { /* ASAP still works; slot errors surface on submit */ }
}
async function refreshManualQuote() {
  const bill = $("#manualBill");
  const lines = manualLines();
  if (!lines.length) { bill.innerHTML = `<p class="muted">Add items to see the server bill.</p>`; return; }
  try {
    const d = await tool("cart_quote", cartQuotePayload({
      tenantSlug: state.tenantSlug, branchId: manualBranchId(),
      lines, orderType: $("#manualOrderType").value }));
    const q = normQuote(d);
    bill.innerHTML = `<p class="total-row"><span>Item total</span><strong>${inr(q.itemTotal)}</strong></p>
      ${q.deliveryCharge ? `<p class="total-row"><span>Delivery</span><strong>${inr(q.deliveryCharge)}</strong></p>` : ""}
      <p class="total-row"><span>To collect</span><strong>${inr(q.total)}</strong></p>`;
  } catch (e) { bill.innerHTML = `<p class="error">${esc(errText(e))}</p>`; }
}

async function openManualDialog() {
  manualIdempotency = newIdempotencyKey();
  const items = state.categories.flatMap((c) => c.items).filter((i) => i.available);
  $("#manualItems").innerHTML = items.map((it) => `
    <div data-manual-item="${esc(it.id)}" class="manual-item">
      <label><span>${esc(it.name)} · ${inr(it.price)}</span>
        <input name="qty" type="number" min="0" max="100" value="0" inputmode="numeric"></label>
      ${it.variants.length ? `<label><span>Variant</span><select name="variant">
        <option value="">Regular</option>
        ${it.variants.filter((v) => v.available).map((v) =>
          `<option value="${esc(v.id)}">${esc(v.name)} · ${inr(v.price)}</option>`).join("")}
        </select></label>` : ""}
      ${it.addons.filter((a) => a.available).map((a) => `
        <label class="radio-row"><input type="checkbox" name="addon" value="${esc(a.id)}">
          <span>${a.choiceId ? `${esc(it.choices.find((c) => c.id === a.choiceId)?.name)}: ` : ""}${esc(a.name)} · ${inr(a.price)}</span></label>`).join("")}
    </div>`).join("") || `<p class="muted">Menu not loaded yet.</p>`;
  $$("#manualItems input, #manualItems select").forEach((el) =>
    el.addEventListener("change", refreshManualQuote));
  const branchWrap = $("#manualBranchWrap");
  const branchSel = $("#manualBranch");
  const isOwner = state.customer?.role === "owner";
  branchWrap.hidden = !isOwner;
  if (isOwner) {
    const branches = (state.config?.branches ?? [])
      .filter((b) => b.status === "active");
    branchSel.innerHTML = branches.map((b) =>
      `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join("");
    if (state.config?.branchId) branchSel.value = state.config.branchId;
  }
  await loadManualSlots();
  $("#manualAddress").hidden = $("#manualOrderType").value !== "delivery";
  syncManualCustomerRequired();
  refreshManualQuote();
  $("#manualDialog").showModal();
}
$("#takeOrderBtn").onclick = openManualDialog;
$("#manualOrderType").addEventListener("change", () => {
  $("#manualAddress").hidden = $("#manualOrderType").value !== "delivery";
  syncManualCustomerRequired();
  refreshManualQuote();
});
$("#manualEntry").addEventListener("change", syncManualCustomerRequired);
$("#manualBranch").addEventListener("change", () => {
  loadManualSlots();
  refreshManualQuote();
});

$("#manualForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (manualPlacing) return;
  const err = $("#manualError"); showError(err, "");
  const fd = new FormData(e.target);
  const orderType = String(fd.get("orderType") || "delivery");
  const lines = manualLines();
  if (!lines.length) return showError(err, "Add at least one item.");
  const paymentMethod = paymentMethodFor(orderType,
    String(fd.get("paymentChoice") || "cash"), state.config?.paymentMethods);
  if (!paymentMethod) return showError(err, t("paymentUnavailable"));
  const address = orderType === "delivery" ? {
    line1: String(fd.get("line1") || "").trim(),
    area: String(fd.get("area") || "").trim() || null,
    city: String(fd.get("area") || "").trim() || null,
    pincode: String(fd.get("pincode") || "").trim() || null,
    landmark: String(fd.get("landmark") || "").trim() || null,
  } : undefined;
  if (orderType === "delivery" && !address.line1)
    return showError(err, t("needAddress"));
  const entry = String(fd.get("entry") || "phone");
  const customerName = String(fd.get("customerName") || "").trim();
  const customerPhone = String(fd.get("customerPhone") || "").replace(/[^\d+]/g, "");
  if (manualCustomerRequired(entry, orderType)
      && (!customerName || customerPhone.replace(/\D/g, "").length < 10)) {
    return showError(err,
      "Customer name and phone are required (optional only for walk-in takeaway).");
  }
  const body = manualOrderPayload({
    entry,
    branchId: manualBranchId(),
    customerName,
    customerPhone,
    lines, orderType, paymentMethod, address,
    slotId: String(fd.get("slotId") || "") || undefined,
    paymentCollected: fd.get("paymentCollected")
      ? { method: String(fd.get("paymentChoice") || "cash") } : undefined,
    note: String(fd.get("note") || "").trim() || undefined,
    idempotencyKey: manualIdempotency,
  });
  manualPlacing = true; $("#manualSubmit").disabled = true;
  try {
    const d = await tool("order_manual_create", body);
    toast(`Manual order ${d.state || "accepted"}${d.orderNumber ? " · " + d.orderNumber : ""} · ${inr((d.totalPaise || 0) / 100)}`);
    manualIdempotency = null;
    e.target.reset();
    $("#manualDialog").close();
  } catch (ex) {
    // Keep manualIdempotency: retrying this entry must not duplicate.
    showError(err, errText(ex));
  } finally { manualPlacing = false; $("#manualSubmit").disabled = false; }
});

/* ---------- staff: customer chats ---------- */
// WhatsApp and Telegram chats: read them, answer, take over from the
// assistant and hand back. The server allows owner, manager and cashier only.
const chats = { open: null, timer: null };
const chatTime = (at) => (at ? new Date(at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "");
function closeChats() {
  clearInterval(chats.timer);
  chats.open = null;
  if ($("#chatsDialog").open) $("#chatsDialog").close();
}
async function refreshChats() {
  try {
    if (chats.open) await showChat(); else await showChatList();
    showError($("#chatsError"), "");
  } catch (e) { showError($("#chatsError"), errText(e)); }
}
async function showChatList() {
  const list = (await tool("chat_list", {})).chats;
  if (chats.open) return;
  $("#chatOpen").hidden = true; $("#chatBack").hidden = true; $("#chatList").hidden = false;
  $("#chatsHeading").textContent = "Chats";
  const html = list.map((c) => `
    <button type="button" class="chat-row" data-chat="${esc(c.id)}">
      <strong>${esc(c.name || "Customer")}</strong> <span class="muted small">${esc(c.channel)} · ${esc(chatTime(c.lastAt))}</span>
      ${c.mode === "human" ? `<span class="chat-wait">Needs a person${c.reason ? `: ${esc(c.reason)}` : ""}</span>` : ""}
      <span class="muted small chat-last">${esc((c.lastText || "").slice(0, 90))}</span>
    </button>`).join("") || `<p class="muted">No chats yet. Customers who write on WhatsApp or Telegram appear here.</p>`;
  // Unchanged: leave it, so that keyboard focus stays where it is.
  if ($("#chatList").dataset.html === html) return;
  $("#chatList").dataset.html = html;
  $("#chatList").innerHTML = html;
  $$("#chatList [data-chat]").forEach((b) => { b.onclick = () => { chats.open = b.dataset.chat; refreshChats(); }; });
}
async function showChat() {
  const id = chats.open;
  const c = await tool("chat_messages", { chatId: id });
  if (chats.open !== id) return;
  $("#chatList").hidden = true; $("#chatOpen").hidden = false; $("#chatBack").hidden = false;
  $("#chatsHeading").textContent = c.name || "Customer";
  $("#chatState").textContent = c.mode === "human"
    ? "You are answering. The assistant is quiet in this chat." : "The assistant is answering. Sending a message takes over.";
  $("#chatModeBtn").textContent = c.mode === "human" ? "Hand back to the assistant" : "Take over this chat";
  $("#chatModeBtn").dataset.mode = c.mode === "human" ? "agent" : "human";
  const who = { person: "", agent: "Assistant", staff: "Staff", system: "Automatic" };
  const box = $("#chatMessages");
  const html = c.messages.map((m) => `<div class="chat-msg${m.from === "person" ? "" : " ours"}">${esc(m.text || "(no text)")}
    <span class="muted small">${m.kind === "voice" && m.from === "person" ? "🎤 " : ""}${esc([who[m.from], chatTime(m.at),
      m.delivery === "failed" ? "NOT SENT" : m.delivery && m.delivery !== "sent" ? "sending" : ""].filter(Boolean).join(" · "))}</span></div>`).join("");
  if (box.dataset.html !== html) { box.dataset.html = html; box.innerHTML = html; box.scrollTop = box.scrollHeight; }
}
$("#chatsBtn").onclick = () => {
  chats.open = null;
  $("#chatsDialog").showModal();
  refreshChats();
  clearInterval(chats.timer);
  chats.timer = setInterval(refreshChats, 5000);
};
$("#chatsDialog").addEventListener("close", () => clearInterval(chats.timer));
$("#chatBack").onclick = () => { chats.open = null; $("#chatForm").reset(); refreshChats(); };
$("#chatModeBtn").onclick = async (e) => {
  try { await tool("chat_mode", { chatId: chats.open, mode: e.currentTarget.dataset.mode }); } catch (ex) { return showError($("#chatsError"), errText(ex)); }
  refreshChats();
};
$("#chatForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const button = $("#chatForm button"), text = String(new FormData(e.target).get("text") || "").trim();
  if (!text || button.disabled) return;
  button.disabled = true;
  try {
    await tool("chat_reply", { chatId: chats.open, text });
    e.target.reset();
    refreshChats();
  } catch (ex) { showError($("#chatsError"), errText(ex)); } finally { button.disabled = false; }
});

/* ---------- tracking ---------- */
// The last order survives a page reload, so a customer who closes the tab
// can still follow it. Only the id is stored; the server checks ownership.
const orderKey = () => `pf-order:${state.tenantSlug}`;
function rememberOrder() { if (!state.sample && state.order?.id) localStorage.setItem(orderKey(), state.order.id); }
function forgetOrder() { localStorage.removeItem(orderKey()); }
const FINISHED = ["delivered", "picked_up", "rejected", "cancelled", "void", "no_show"];
async function resumeOrder() {
  const orderId = state.sample || !state.token ? null : localStorage.getItem(orderKey());
  if (!orderId) return;
  try {
    const order = normOrder(await tool("order_status", { orderId }));
    if (FINISHED.includes(order.status)) return forgetOrder();
    state.order = order; showTracking();
  } catch (e) { if (e.code === "NOT_FOUND" || e.code === "UNAUTHENTICATED") forgetOrder(); }
}
const STATUS_FLOW = ["placed", "accepted", "preparing", "ready", "out_for_delivery", "delivered"];
function statusLabel(s) { const k = "status_" + s; return t(k) !== k ? t(k) : s.replaceAll("_", " "); }
function showTracking() {
  $("#menuView").hidden = true; $("#trackingView").hidden = false; renderCartBar();
  renderTracking(state.order);
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(() => pollStatus(true), 10000);
  pollStatus(false);
  window.scrollTo({ top: 0 });
}
function renderTracking(o) {
  if (!o) return;
  $("#trackOrderNo").textContent = `${t("orderNo")} ${o.number || o.id}`;
  const meta = [statusLabel(o.status),
    o.scheduledFor ? `${t("scheduledFor")} ${fmtDateTime(o.scheduledFor)}` : "",
    ["placed", "accepted", "preparing"].includes(o.status) && state.config?.prepMinutes
      ? t("eta", state.config.prepMinutes) : "",
    o.paymentMethod === "online_now" && o.paymentState === "paid" ? t("paid") : "",
    o.invoiceNumber ? `${t("invoice")} ${o.invoiceNumber}` : ""].filter(Boolean);
  $("#trackMeta").textContent = meta.join(" · ");
  const cancelled = ["cancelled", "rejected", "void", "no_show"].includes(o.status);
  const flow = o.orderType === "takeaway"
    ? [...STATUS_FLOW.filter((s) => s !== "out_for_delivery" && s !== "delivered"), "picked_up"]
    : STATUS_FLOW;
  const stepStatus = ["scheduled_pending_acceptance", "scheduled"].includes(o.status)
    ? "placed" : o.status;
  const idx = flow.indexOf(stepStatus);
  $("#trackStepper").innerHTML = cancelled
    ? `<li class="cancelled"><span class="dot">✕</span><span>${esc(statusLabel(o.status))}</span></li>`
    : flow.map((s, i) => `<li class="${i < idx ? "done" : i === idx ? "current" : ""}"
        ${i === idx ? 'aria-current="step"' : ""}>
        <span class="dot">${i < idx ? "✓" : i + 1}</span><span>${esc(statusLabel(s))}</span></li>`).join("");
  $("#trackLines").innerHTML = o.lines.map((l) => `
    <div class="bill-row"><span>${l.qty} × ${esc(l.name)}${l.sub ? ` <span class="muted">(${esc(l.sub)})</span>` : ""}</span>
    <span>${l.total !== undefined ? esc(inr(l.total)) : ""}</span></div>`).join("");
  $("#payBox").hidden = !o.payNow;
  if (o.payNow) $("#payNowBtn").textContent = t("payNow", inr(o.total));
  $("#refundBox").hidden = !o.refunds?.length;
  $("#refundBox").innerHTML = (o.refunds ?? []).map((r) => `<p>↩ ${esc(t(r.state === "done" ? "refundDone" : "refundPending", inr(r.amount)))}${
    r.creditNote ? ` · ${esc(t("creditNote"))} ${esc(r.creditNote)}` : ""}</p>`).join("");
  $("#trackTotal").textContent = o.total !== undefined ? inr(o.total) : "—";
  $("#cancelOrder").hidden = // the server also checks the cancel window
    !["placed", "scheduled_pending_acceptance", "scheduled", "accepted"].includes(o.status);
  if (cancelled || ["delivered", "picked_up"].includes(o.status)) clearInterval(state.pollTimer);
}
async function pollStatus(quiet) {
  if (!state.order?.id) return;
  try {
    const d = await tool("order_status", { orderId: state.order.id });
    const fresh = normOrder(d);
    state.order = { ...state.order, ...fresh,
      lines: fresh.lines.length ? fresh.lines : state.order.lines,
      total: fresh.total ?? state.order.total, number: fresh.number || state.order.number };
    renderTracking(state.order);
    $("#trackUpdated").textContent = t("updatedJustNow");
    showError($("#trackError"), "");
  } catch (e) {
    $("#trackUpdated").textContent = t("reconnecting");
    if (!quiet) showError($("#trackError"), errText(e));
  }
}
$("#refreshStatus").onclick = () => pollStatus(false);
$("#cancelOrder").onclick = async () => {
  if (!state.order?.id || !confirm(t("cancelConfirm"))) return;
  try {
    const d = await tool("order_cancel_request", { orderId: state.order.id });
    toast(t("cancelSent"));
    if (d) { state.order = { ...state.order, ...normOrder(d) }; renderTracking(state.order); }
    pollStatus(true);
  } catch (e) { showError($("#trackError"), errText(e)); }
};
$("#backToMenu").onclick = () => {
  clearInterval(state.pollTimer);
  $("#trackingView").hidden = true; $("#menuView").hidden = false; renderCartBar();
};

/* ---------- pay online ---------- */
// Core opens the payment and only the payment company can say it is paid;
// this page never does. The one checkout there is so far is the test page.
let payAttempt = null;
async function startPayment() {
  showError($("#trackError"), "");
  try {
    payAttempt = await tool("payment_online_start", { orderId: state.order.id });
    if (payAttempt.checkout?.type !== "standin") throw new ApiError(t("paymentUnavailable"));
    $("#payAmount").textContent = inr(payAttempt.amountPaise / 100);
    showError($("#payError"), "");
    $("#payDialog").showModal();
  } catch (e) { showError($("#trackError"), errText(e)); }
}
async function finishPayment(outcome) {
  $("#payOk").disabled = $("#payFail").disabled = true;
  try {
    await tool("payment_test_complete", { attemptId: payAttempt.attemptId, outcome });
    $("#payDialog").close();
    if (outcome === "failed") showError($("#trackError"), t("payFailed"));
    await pollStatus(true);
  } catch (e) { showError($("#payError"), errText(e)); } finally { $("#payOk").disabled = $("#payFail").disabled = false; }
}
$("#payNowBtn").onclick = startPayment;
$("#payOk").onclick = () => finishPayment("paid");
$("#payFail").onclick = () => finishPayment("failed");

/* ---------- table booking ---------- */
const book = { party: 2, max: 12, startsAt: null, key: null, seq: 0 };
const BOOKING_OPEN = ["requested", "counter_proposed", "confirmed"];
function renderBookButton() {
  $("#partyOut").textContent = book.party;
  $("#bookSubmit").textContent = state.token ? t("askTable") : t("loginToBook");
}
async function loadTimes() {
  const seq = ++book.seq, box = $("#bookTimes"), date = $("#bookDate").value;
  book.key = null;
  renderBookButton();
  box.innerHTML = `<p class="muted">${esc(t("loadingSlots"))}</p>`;
  try {
    const d = await tool("reservation_availability", { tenantSlug: state.tenantSlug,
      ...(state.config?.branchId ? { branchId: state.config.branchId } : {}),
      ...(date ? { date } : {}), partySize: book.party });
    if (seq !== book.seq) return;
    book.max = d.maxParty;
    const input = $("#bookDate");
    input.min = d.today; input.value = d.date;
    input.max = new Date(Date.parse(d.today) + d.daysAhead * 86400000).toISOString().slice(0, 10);
    if (!d.times.some((x) => x.available && x.startsAt === book.startsAt)) book.startsAt = null;
    box.innerHTML = d.times.some((x) => x.available) ? d.times.map((x) => `<button type="button" data-time="${esc(x.startsAt)}"
      ${x.available ? "" : "disabled"} aria-pressed="${x.startsAt === book.startsAt}">${esc(restaurantTime(x.startsAt))}
      <small>${esc(t(x.available ? "available" : "full"))}</small></button>`).join("") : `<p class="muted">${esc(t("noTables"))}</p>`;
    $$("#bookTimes [data-time]").forEach((b) => { b.onclick = () => {
      book.startsAt = b.dataset.time; book.key = null;
      $$("#bookTimes [data-time]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    }; });
  } catch (e) { if (seq === book.seq) { box.innerHTML = ""; showError($("#bookError"), errText(e)); } }
}
const restaurantTime = (at, more = {}) => new Date(at).toLocaleString(state.lang === "te" ? "te-IN" : "en-IN",
  { timeZone: state.config?.timezone || "Asia/Kolkata", hour: "numeric", minute: "2-digit", ...more });
async function showMyBookings() {
  renderBookButton();
  const box = $("#myBookings");
  if (!state.token || (state.customer?.role ?? "customer") !== "customer") { box.innerHTML = ""; return; }
  try {
    const { reservations } = await tool("reservation_list", {});
    const shown = reservations.filter((r) => BOOKING_OPEN.includes(r.state)).concat(
      reservations.filter((r) => !BOOKING_OPEN.includes(r.state)).slice(0, 1));
    box.innerHTML = shown.map((r) => `<div class="card booking">
      <strong>${esc(t("booking"))} ${esc(r.number)} · ${esc(t(`booking_${r.state}`))}</strong>
      <p>${esc(restaurantTime(r.startsAt, { weekday: "short", day: "numeric", month: "short" }))} · ${esc(r.partySize)} ${esc(t("people"))}</p>
      ${r.reason ? `<p class="muted">${esc(r.reason)}</p>` : ""}
      ${BOOKING_OPEN.includes(r.state) ? `<div class="row-gap">
        ${r.state === "counter_proposed" ? `<button type="button" class="btn btn-primary" data-booking="${esc(r.id)}" data-to="confirmed">${esc(t("acceptTime"))}</button>` : ""}
        <button type="button" class="btn btn-danger-outline" data-booking="${esc(r.id)}" data-to="cancelled">${esc(t("cancelBooking"))}</button></div>` : ""}
    </div>`).join("");
    $$("#myBookings [data-booking]").forEach((b) => { b.onclick = async () => {
      if (b.dataset.to === "cancelled" && !confirm(t("cancelBookingConfirm"))) return;
      try { await tool("reservation_update", { reservationId: b.dataset.booking, state: b.dataset.to }); } catch (e) { showError($("#bookError"), errText(e)); }
      showMyBookings(); loadTimes();
    }; });
  } catch (e) { box.innerHTML = ""; if (e.code === "UNAUTHENTICATED") { clearLogin(); renderAuth(); renderBookButton(); } }
}
$("#bookTableBtn").onclick = () => {
  showError($("#bookError"), "");
  const nameInput = $("#bookForm input[name=name]");
  nameInput.value ||= $("#checkoutForm input[name=customerName]").value || state.customer?.name || "";
  $("#bookDialog").showModal();
  loadTimes(); showMyBookings();
};
$("#partyMinus").onclick = () => { book.party = Math.max(1, book.party - 1); loadTimes(); };
$("#partyPlus").onclick = () => { book.party = Math.min(book.max, book.party + 1); loadTimes(); };
$("#bookDate").addEventListener("change", () => loadTimes());
$("#bookForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("#bookError"), fd = new FormData(e.target); showError(err, "");
  if (!book.startsAt) return showError(err, t("chooseTime"));
  if (!state.token) { renderAuth(); $("#authDialog").showModal(); return; }
  const name = String(fd.get("name") || "").trim(), note = String(fd.get("note") || "").trim();
  if (!name) return showError(err, t("needName"));
  // The same key on a second try, so that one booking is made.
  book.key ||= newIdempotencyKey();
  $("#bookSubmit").disabled = true;
  try {
    const r = await tool("reservation_create", { startsAt: book.startsAt, partySize: book.party, name,
      ...(note ? { note } : {}), idempotencyKey: book.key });
    book.startsAt = null;
    toast(t(r.state === "confirmed" ? "bookingSure" : "bookingAsked"));
    await Promise.all([showMyBookings(), loadTimes()]);
    $("#bookDialog").scrollTo({ top: 0 }); // the new booking is listed at the top
  } catch (ex) {
    if (ex.code === "UNAUTHENTICATED") { clearLogin(); renderAuth(); $("#authDialog").showModal(); }
    showError(err, errText(ex));
    if (["SLOT_FULL", "SLOT_CLOSED"].includes(ex.code)) loadTimes();
  } finally { $("#bookSubmit").disabled = false; }
});

/* ---------- sample mode / wiring / init ---------- */
const DEMO_ALLOWED = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
function renderSample() {
  // Customers of a live restaurant never see the demo switch.
  $("#sampleToggle").hidden = !DEMO_ALLOWED && !state.sample;
  $("#sampleBanner").hidden = !state.sample;
  $("#sampleToggle").setAttribute("aria-pressed", String(state.sample));
}
async function setSample(on, { silent = false } = {}) {
  state.sample = on; renderSample();
  state.cart.clear(); state.quote = null; state.slot = null;
  if (!silent) toast(on ? t("sampleOn") : t("liveMode"));
  await boot();
}
$("#sampleToggle").onclick = () => setSample(!state.sample);
$("#exitSample").onclick = () => setSample(false);
$("#langToggle").onclick = () => {
  state.lang = state.lang === "en" ? "te" : "en";
  localStorage.setItem("pf-lang", state.lang);
  applyI18n(); renderMeta(); renderSiteLink(); renderOpenState(); renderPaused();
  if (state.table) { renderTable(); pollTable(); } renderSessionTabs();
  renderMenu(); // category/session labels re-render in the new language
  renderCartBar(); renderCartLines(); renderBill(); renderAuth();
  if (state.when === "scheduled") { renderDateChips(); loadSlots(); }
  if (state.order && !$("#trackingView").hidden) renderTracking(state.order);
};
$$("#vegFilter button").forEach((b) => b.onclick = () => {
  state.vegFilter = b.dataset.veg;
  $$("#vegFilter button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  renderMenu();
});
$("#searchInput").addEventListener("input", (e) => {
  state.search = e.target.value.trim().toLowerCase(); renderMenu();
});
$$("#fulfilmentSeg button").forEach((b) => b.onclick = () => setOrderType(b.dataset.orderType));
$$("#whenSeg button").forEach((b) => b.onclick = () => setWhen(b.dataset.when));
$("#cartBar").onclick = () => { renderCartLines(); refreshQuote(); $("#cartDialog").showModal(); };
$$("dialog [data-close]").forEach((b) => b.onclick = () => b.closest("dialog").close());
$("#tenantForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const slug = $("#tenantInput").value.trim();
  if (slug) location.href = `/r/${encodeURIComponent(slug)}${state.sample ? "?sample=1" : ""}`;
});

async function boot() {
  applyI18n(); renderSample(); renderAuth();
  $("#tenantLabel").textContent = state.tenantSlug;
  $("#tenantInput").value = state.tenantSlug;
  try {
    await loadConfig();
  } catch (e) {
    $("#restName").textContent = state.tenantSlug;
    $("#menuStatus").innerHTML = `<div class="error" role="alert">${esc(errText(e))}
      <button type="button" class="link-btn" id="bootRetry">${esc(t("retry"))}</button></div>`;
    $("#bootRetry").onclick = () => location.reload();
    return;
  }
  renderAuth(); // some buttons depend on the settings
  renderCartLines(); renderCartBar();
  await openTable();
  await loadMenu();
  if (!state.table) await resumeOrder();
}
boot();
