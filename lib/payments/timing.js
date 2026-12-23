// How long the server waits on PayPal after a capture call that got no
// answer (#140, #144, #148). Here, without the database, so db.js and the
// checkout share them.

// How long after a capture call that got no answer PayPal may still finish
// it: until then, an order PayPal shows without a capture is not told "you
// have not been charged" once its hold has ended (#140). PayPal answers a
// capture in seconds; the call gives up after 10. The hold itself is not kept
// for this long: the channel sync and asking for the stay again may let it go,
// and money that lands after that is refunded in full (#148(3)).
export const CAPTURE_ANSWER_WAIT_MINUTES = 15;

// A capture call PayPal did not answer (#140) is asked about for this long
// after it: PayPal shows a capture it took long before then (#144). One PayPal
// never answered about in that time is shown to the host to check (#148).
export const UNANSWERED_CAPTURE_RECHECK_HOURS = 24;
