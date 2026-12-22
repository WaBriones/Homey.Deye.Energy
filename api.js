'use strict';

// App Web API: /bills (GET/POST, the same data as the bill widget); /token (GET, expiry and
// whether it can renew, no secrets) and /token/renew (POST, log in again with the stored login);
// /inverter (GET, every field the inverter reports right now;
// ?date=YYYY-MM-DD gives that day's PV string profile instead). Read-only.
// /dashboard and /solar (GET): the data the widgets show.
// /alerts/test (POST { which: 'waste' | 'short' }): start that Flow trigger with sample figures.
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
  async getDashboard({ homey }) {
    return homey.app.getDashboardData();
  },
  async getSolarReport({ homey }) {
    return homey.app.getSolarReport();
  },
  async testAlert({ homey, body }) {
    return homey.app.testAlert(body && body.which);
  },
  async getInverterReadings({ homey, query }) {
    return homey.app.getInverterReadings(query && query.date);
  },
};
