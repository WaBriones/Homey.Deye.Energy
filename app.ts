'use strict';

import Homey from 'homey';
import DeyeAPI from './lib/deye_api';
import type DeyeStationInverter from './drivers/deye_station/devices/deyeStationInverter';

export default class DeyeApp extends Homey.App {
  api!: DeyeAPI;

  readonly updateNotes: { version: string; date: string; changes: string }[] = [];

  async onInit() {
    this.log('MyApp has been initialized');

    this.updateNotes.forEach(note => {
      if (note.version === this.manifest.version) {
        if(this.homey.settings.get('last_update_note') === note.version) return;

        this.homey.settings.set('last_update_note', note.version);
        this.homey.notifications.createNotification({ 
          excerpt: `☀️ Deye Energy (v${note.version}): ${note.changes}`,
        });
      }
    });
    
    this.api = new DeyeAPI();
  }

  /** The inverter the dashboard widgets show: the first one paired. */
  dashboardDevice(): DeyeStationInverter | undefined {
    try {
      const devices = this.homey.drivers.getDriver('deye_station').getDevices();
      return devices.find(d => typeof (d as DeyeStationInverter).getDashboardData === 'function') as DeyeStationInverter | undefined;
    } catch (e) {
      return undefined; // driver not ready yet
    }
  }

  /** Data for the dashboard widgets (their api.js calls this). */
  getDashboardData() {
    const device = this.dashboardDevice();
    return device ? device.getDashboardData() : { ready: false, noDevice: true };
  }

  /** One day's power profile and energy split, for the "energy day" widget. */
  async getDayHistory(date?: string) {
    const device = this.dashboardDevice();
    if (!device) return { ready: false, noDevice: true };
    return device.getDayHistory(date);
  }

  /** Solar kWh per day for the past year, for the calendar widget. */
  async getSolarReport() {
    const device = this.dashboardDevice();
    if (!device) return { ready: false, noDevice: true };
    return device.getSolarReport();
  }

  /** The past year of billing cycles, for the bill widget. */
  async getBillHistory() {
    const device = this.dashboardDevice();
    if (!device) return { ready: false, noDevice: true };
    return device.getBillHistory();
  }

  /** Save the bill's figures (and dates) for a past cycle. */
  async saveBill(body: any) {
    const device = this.dashboardDevice();
    if (!device) throw new Error('No Deye inverter in Homey.');
    return device.saveBill(body || {});
  }

  /** The DeyeCloud token's expiry and whether it can renew itself (no secrets). */
  tokenStatus() {
    const device = this.dashboardDevice();
    return device ? device.tokenStatus() : { noDevice: true };
  }

  /** Renew the DeyeCloud token now with the stored login. */
  async renewToken() {
    const device = this.dashboardDevice();
    if (!device) throw new Error('No Deye inverter in Homey.');
    return device.renewTokenNow();
  }

  /** Every field the inverter reports right now (PV strings, battery limits, ...), or a day's PV string profile. Read-only. */
  async getInverterReadings(date?: string) {
    const device = this.dashboardDevice();
    if (!device) throw new Error('No Deye inverter in Homey.');
    return device.getInverterReadings(date);
  }

  /** Start a solar alert Flow with sample figures. */
  async testAlert(which: any) {
    const device = this.dashboardDevice();
    if (!device) throw new Error('No Deye inverter in Homey.');
    return device.testAlert(which);
  }

  /** Push fresh data to open widgets. */
  emitDashboard(device: DeyeStationInverter) {
    if (this.dashboardDevice() !== device) return;
    this.homey.api.realtime('deye_update', device.getDashboardData());
  }
}

module.exports = DeyeApp;
