// A mailer for tests: keeps what it was given in `sent`. Set failNext to make
// the next send throw, as a provider that refuses would.
export const createFakeMailer = () => {
  const mailer = {
    provider: "fake",
    sent: [],
    failNext: false,
    send: async (mail) => {
      if (mailer.failNext) {
        mailer.failNext = false;
        throw new Error("fake mail provider refused the email");
      }
      mailer.sent.push(mail);
      return { id: `fake-${mailer.sent.length}` };
    },
  };
  return mailer;
};
