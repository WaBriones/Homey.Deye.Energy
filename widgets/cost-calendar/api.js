'use strict';

module.exports = {
  async getData({ homey }) {
    return homey.app.getDashboardData();
  },
  async getSolar({ homey }) {
    return homey.app.getSolarReport();
  },
};
