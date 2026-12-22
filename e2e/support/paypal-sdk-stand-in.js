// What the checkout page loads instead of PayPal's JS SDK in the e2e test
// (PLAN P6-5): e2e/booking.spec.js answers https://www.paypal.com/sdk/js with
// this file. It keeps the part of paypal.Buttons the page uses. render() shows
// one button; pressing it does what the PayPal window would: asks the page for
// an order (createOrder, which asks the server for one) and approves it at once
// (onApprove, which has the server capture it from the PayPal stand-in that
// `dev-local --e2e` runs). No PayPal window opens and nothing leaves the machine.
window.paypal = {
  Buttons(options) {
    let button = null;
    return {
      render(container) {
        button = document.createElement("button");
        button.type = "button";
        button.className = "btn btn-primary";
        button.style.width = "100%";
        button.textContent = "Pay with the PayPal stand-in";
        button.addEventListener("click", async () => {
          button.disabled = true;
          try {
            const orderID = await options.createOrder({}, {});
            await options.onApprove({ orderID }, { restart: async () => {} });
          } catch (error) {
            // As PayPal does when createOrder or onApprove fails.
            options.onError?.(error);
          } finally {
            button.disabled = false;
          }
        });
        container.append(button);
        return Promise.resolve();
      },
      close() {
        button?.remove();
        return Promise.resolve();
      },
    };
  },
};
