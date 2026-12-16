'use strict';

module.exports = {
  async getData({ homey }) {
    return homey.app.getDashboardData();
  },
  async getHistory({ homey }) {
    return homey.app.getBillHistory();
  },
  async saveBill({ homey, body }) {
    return homey.app.saveBill(body);
  },
  async setRate({ homey, body }) {
    return homey.app.setRate(body && body.rate);
  },
};
