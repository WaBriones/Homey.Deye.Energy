'use strict';

// App Web API: /bills (GET/POST, the same data as the bill widget); /token (GET, expiry and
// whether it can renew, no secrets) and /token/renew (POST, log in again with the stored login).
module.exports = {
  async getBillHistory({ homey }) {
    return homey.app.getBillHistory();
  },
  async saveBill({ homey, body }) {
    return homey.app.saveBill(body);
  },
  async getTokenStatus({ homey }) {
    return homey.app.tokenStatus();
  },
  async renewToken({ homey }) {
    return homey.app.renewToken();
  },
};
