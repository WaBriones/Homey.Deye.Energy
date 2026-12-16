'use strict';

// App Web API (GET/POST /api/app/com.briones.deye/bills), the same data as the bill widget.
module.exports = {
  async getBillHistory({ homey }) {
    return homey.app.getBillHistory();
  },
  async saveBill({ homey, body }) {
    return homey.app.saveBill(body);
  },
};
