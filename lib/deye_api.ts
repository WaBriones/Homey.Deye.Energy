'use strict';

import { addDays } from './energy_math';
import axios, { AxiosRequestHeaders } from 'axios';
import { log } from 'console';
import { sha256 } from 'js-sha256';

const Homey = require('homey');

export enum DEVICE_STATE {
  ONLINE = 1,
  ALERT = 2, 
  OFFLINE = 3
}

export enum ON_OFF {
  ON = 'on',
  OFF = 'off'
};

export enum WORK_MODE { 
  SELLING_FIRST = 'SELLING_FIRST', 
  ZERO_EXPORT_TO_LOAD = 'ZERO_EXPORT_TO_LOAD',
  ZERO_EXPORT_TO_CT = 'ZERO_EXPORT_TO_CT'
}

export enum ENERGY_PATTERN {
  BATTERY_FIRST = 'BATTERY_FIRST', 
  LOAD_FIRST = 'LOAD_FIRST'
}

export enum BATTERY_MODE_CONTROL {
  GEN_CHARGE = 'GEN_CHARGE',
  GRID_CHARGE = 'GRID_CHARGE'
}

export enum BATTERY_PARAMETER {
  MAX_CHARGE_CURRENT = 'MAX_CHARGE_CURRENT',
  MAX_DISCHARGE_CURRENT = 'MAX_DISCHARGE_CURRENT',
  GRID_CHARGE_AMPERE = 'GRID_CHARGE_AMPERE',
  BATT_LOW = 'BATT_LOW'
}

export enum DATA_CENTER {
  EMEA_APAC = 'EMEA_APAC',
  AMEA = 'AMEA'
}

export enum DAYS_OF_WEEK {
  MONDAY = 'MONDAY',
  TUESDAY = 'TUESDAY',
  WEDNESDAY = 'WEDNESDAY',
  THURSDAY = 'THURSDAY',
  FRIDAY = 'FRIDAY',
  SATURDAY = 'SATURDAY',
  SUNDAY = 'SUNDAY'
}

export enum WORK_MODE_POWER_TYPE {
  MAX_SELL_POWER = 'MAX_SELL_POWER',
  MAX_SOLAR_POWER = 'MAX_SOLAR_POWER',
  ZERO_EXPORT_POWER = 'ZERO_EXPORT_POWER'
}

export interface IDeyeToken {
  accessToken: string;
  refreshToken: string; 
  expiresIn: number;
}

interface IDeyeStationBase {
  id: number;
  name: string;
  locationLat: number;
  locationLng: number;
  locationAddress: string;
  regionNationId: number;
  regionTimezone: string;
  gridInterconnectionType: string;
  installedCapacity: number;
  startOperatingTime: number;
  createdDate: number;
  contactPhone: string;
  ownerName: string;
}

export interface IDeyeStation extends IDeyeStationBase {
  batterySOC: number;
  connectionStatus: string;
  generationPower: number;
  lastUpdateTime: number; 
}

export interface IDeyeStationWithDevice extends IDeyeStationBase {
  type: string;
  deviceTotal: number,
  deviceListItems: {
    deviceSn: string,
    deviceType: string,
    stationId: number
  }[]
}

export interface IDeyeStationLatestData {
    generationPower: number;
    consumptionPower: number;
    gridPower: number;
    purchasePower: number;
    wirePower: number;
    chargePower: number;
    dischargePower: number;
    batteryPower: number;
    batterySOC: number;
    irradiateIntensity: number;
    lastUpdateTime: number;
}

export interface IDeyeDeviceLatestKeyValue<T> {
  key: string | null;
  value: T;
  unit: string;
}

export interface IDeyeDeviceLatestData {
  deviceSn: string;
  deviceType: string;
  deviceState: DEVICE_STATE;
  collectionTime: number;
  dataList: IDeyeDeviceLatestKeyValue<string>[];
}

interface IDeyeTimeUseSetting {
  power: number;
  voltage: number;
  time: string;
  enableGridCharge: boolean;
  enableGeneration: boolean;
  soc: number
}

export interface IDeyeTOUData {
  touAction: ON_OFF;
  timeUseSettingItems: IDeyeTimeUseSetting[];
}

export interface IDeyeCommissionResponse {
  code: string;
  msg: string;
  success: boolean;
  requestId: string;
  orderId: number;
  collectionTime: number;
  connectionStatus: number;
}

export default class DeyeAPI {

  getDataCenterUrl(dc: DATA_CENTER){
    switch(dc){
      case DATA_CENTER.AMEA :
        return 'us1-developer.deyecloud.com';
      default :
        return 'eu1-developer.deyecloud.com';
    }
  }

  getRequestConfig(method: string, dc: DATA_CENTER, token: IDeyeToken | null, api: string, payload: any): axios.AxiosRequestConfig<any> {
    const config = {
      method: method,
      maxBodyLength: Infinity,
      url: `https://${this.getDataCenterUrl(dc)}${api}`,
      headers: <AxiosRequestHeaders>{
        'Content-Type': 'application/json'
      },
      data : JSON.stringify(payload)
    }

    if(token){
      config.headers['Authorization'] = `Bearer ${token.accessToken}`;
    }

    return config;
  }

  getPostRequestConfig(dc: DATA_CENTER, token: IDeyeToken | null, api: string, payload: any): axios.AxiosRequestConfig<any> {
    return this.getRequestConfig('post', dc, token, api, payload);
  }

  getGetRequestConfig(dc: DATA_CENTER, token: IDeyeToken | null, api: string, payload: any): axios.AxiosRequestConfig<any> {
    return this.getRequestConfig('get', dc, token, api, payload);
  }

  /** The form DeyeCloud wants the password in; also what the app keeps to renew the token. */
  hashPassword(password: string): string {
    return sha256(password);
  }

  async login(dc: DATA_CENTER, email: string, password: string): Promise<IDeyeToken> {
    return this.loginWithHash(dc, email, this.hashPassword(password));
  }

  /**
   * Log in with the password's SHA-256 hash. DeyeCloud has no endpoint that
   * takes the refresh token, so this is also how a token is renewed.
   */
  async loginWithHash(dc: DATA_CENTER, email: string, passwordHash: string): Promise<IDeyeToken> {
    const password = passwordHash;
    const token = await this.requestToken(dc, email, password);

    // An account that belongs to an organisation (company) only sees the
    // company's stations with a token issued for that company.
    const companyId = await this.getCompanyId(dc, token);
    if (companyId) {
      log(`Deye account belongs to company ${companyId}, requesting a company token`);
      return this.requestToken(dc, email, password, companyId);
    }

    return token;
  }

  private async requestToken(dc: DATA_CENTER, email: string, password: string, companyId?: number): Promise<IDeyeToken> {
    const resp = await axios.request(this.getPostRequestConfig(dc, null, `/v1.0/account/token?appId=${Homey.env[dc].APP_ID}`,{
      appSecret: Homey.env[dc].APP_SECRET,
      email,
      password, // already SHA-256
      ...(companyId ? { companyId } : {}),
    }));

    if (resp.data?.success) {
      return {
        accessToken: resp.data.accessToken,
        refreshToken: resp.data.refreshToken,
        expiresIn: resp.data.expiresIn,
      };
    }

    throw new Error(`Deye login error! (code ${resp.data?.code}: ${resp.data?.msg})`);
  }

  private async getCompanyId(dc: DATA_CENTER, token: IDeyeToken): Promise<number | undefined> {
    try {
      const resp = await axios.request(this.getPostRequestConfig(dc, token, '/v1.0/account/info', {}));
      return resp.data?.orgInfoList?.[0]?.companyId;
    } catch (err) {
      log('Deye account info error', err);
      return undefined;
    }
  }

  async getStations(dc: DATA_CENTER, token: IDeyeToken): Promise<IDeyeStation[]> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/station/list',{
      page: 1,
      size: 10,
    }));

    if(resp.data?.success){
      if(resp.data.total > 0 && resp.data.stationList.length > 0) {
        return resp.data.stationList;
      }

      throw new Error(`No Station found for this account! (${JSON.stringify(resp.data)})`);
    }

    throw new Error(`Error loading Stations list! (${JSON.stringify(resp.data)})`);
  }

  async getStationsWithDevice(dc: DATA_CENTER, token: IDeyeToken): Promise<IDeyeStationWithDevice[]> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/station/listWithDevice',{
      deviceType: "INVERTER",
      page: 1,
      size: 10,
    }));

    if(resp.data?.success){
      if(resp.data.stationTotal > 0 && resp.data.stationList.length > 0) {
        return resp.data.stationList;
      }

      throw new Error(`No Station with Device found for this account! (${JSON.stringify(resp.data)})`);
    }

    throw new Error(`Error loading Station with Device list! (${JSON.stringify(resp.data)})`);
  }

  async getStationLatest(dc: DATA_CENTER, token: IDeyeToken, stationId: number): Promise<IDeyeStationLatestData> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/station/latest',{
      stationId 
    }));

    if(resp.data?.success){
      return resp.data;
    }

    throw new Error(`Error loading Station latest data! (${resp})`);
  }

  /**
   * A station's history. Granularity 1: one frame about every 5 minutes
   * (power in W, battery SOC). Granularity 2: one row per day (energy in kWh).
   * Dates are YYYY-MM-DD; DeyeCloud refuses a request without an end date.
   */
  async getStationHistory(dc: DATA_CENTER, token: IDeyeToken, stationId: number, granularity: 1 | 2, startAt: string, endAt: string): Promise<any[]> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/station/history',{
      stationId,
      granularity,
      startAt,
      endAt
    }));

    if(resp.data?.success){
      return resp.data.stationDataItems || [];
    }

    throw new Error(`Error loading Station history! (code ${resp.data?.code}: ${resp.data?.msg})`);
  }

  async getDeviceLatest(dc: DATA_CENTER, token: IDeyeToken, deviceSN: string): Promise<IDeyeDeviceLatestData> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/device/latest',{
      deviceList: [deviceSN]
    }));

    if(resp.data?.success && resp.data?.deviceDataList?.length){
      return resp.data.deviceDataList[0];
    }

    throw new Error(`Error loading Device latest data! (${resp})`);
  }

  /** One day's profile of the given measure points (granularity 1). */
  async getDeviceHistory(dc: DATA_CENTER, token: IDeyeToken, deviceSn: string, day: string, measurePoints: string[]): Promise<any[]> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/device/history',{
      deviceSn, granularity: 1, startAt: day, endAt: addDays(day, 1), measurePoints
    })).catch((err: any) => {
      // DeyeCloud explains a refusal in the body
      throw new Error(`Error loading Device history! (${err.response?.data?.code ?? ''} ${err.response?.data?.msg ?? err.message})`);
    });

    if(resp.data?.success) return resp.data.dataList ?? [];

    throw new Error(`Error loading Device history! (${resp.data?.code} ${resp.data?.msg})`);
  }

  async getTimeOfUse(dc: DATA_CENTER, token: IDeyeToken, deviceSN: string): Promise<IDeyeTOUData> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/config/tou',{
      deviceSn: deviceSN
    }));

    if(resp.data?.success){
      return {
        touAction: resp.data.touAction,
        timeUseSettingItems: resp.data.timeUseSettingItems
      };
    }

    throw new Error(`Error loading Time Of Use data! (${resp})`);
  }

  async setMaxSellPower(dc: DATA_CENTER, token: IDeyeToken, deviceSn: string, power: number): Promise<IDeyeCommissionResponse> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/order/sys/power/update',{
      powerType: WORK_MODE_POWER_TYPE.MAX_SELL_POWER,
      value: power,
      deviceSn
    }));

    if(resp.data?.success){
      return resp.data;
    }

    throw new Error(`Error setting Max Sell Power property to ${power}W! (${resp})`);
  }

  async setSolarSell(dc: DATA_CENTER, token: IDeyeToken, deviceSn: string, value: ON_OFF): Promise<IDeyeCommissionResponse> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/order/sys/solarSell/control',{
      action: value,
      deviceSn
    }));

    if(resp.data?.success){
      return resp.data;
    }

    throw new Error(`Error setting Solar Sell property to ${value}! (${resp})`);
  }

  async setWorkMode(dc: DATA_CENTER, token: IDeyeToken, deviceSn: string, value: WORK_MODE): Promise<IDeyeCommissionResponse> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/order/sys/workMode/update',{
      workMode: value,
      deviceSn
    }));

    if(resp.data?.success){
      return resp.data;
    }

    throw new Error(`Error setting Work Mode property to ${value}! (${resp})`);
  }

  async setEnergyPattern(dc: DATA_CENTER, token: IDeyeToken, deviceSn: string, value: ENERGY_PATTERN): Promise<IDeyeCommissionResponse> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/order/sys/energyPattern/update',{
      energyPattern: value,
      deviceSn
    }));

    if(resp.data?.success){
      return resp.data;
    }

    throw new Error(`Error setting Energy Pattern property to ${value}! (${resp})`);
  }

  async setGridPeakShaving(dc: DATA_CENTER, token: IDeyeToken, deviceSn: string, action: ON_OFF, power: number): Promise<IDeyeCommissionResponse> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/order/gridPeakShaving/control',{
      action,
      power,
      deviceSn
    }));

    if(resp.data?.success){
      return resp.data;
    }

    throw new Error(`Error setting Grid Peak Shaving property to ${action} with ${power}W! (${resp})`);
  }

  async setTimeOufUseAction(dc: DATA_CENTER, token: IDeyeToken, deviceSn: string, action: ON_OFF, days: DAYS_OF_WEEK[]): Promise<IDeyeCommissionResponse> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/order/sys/tou/switch',{
      deviceSn,
      action,
      days
    }));

    if(resp.data?.success){
      return resp.data;
    }

    throw new Error(`Error setting Time Of Use Action property to ${action}, ${days}! (${resp})`);
  }

  async setTimeUseSettingItems(dc: DATA_CENTER, token: IDeyeToken, deviceSn: string, timeUseSettingItems:IDeyeTimeUseSetting[]): Promise<IDeyeCommissionResponse> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/order/sys/tou/update',{
      deviceSn,
      timeUseSettingItems
    }));

    if(resp.data?.success){
      return resp.data;
    }

    throw new Error(`Error setting Time Of Use Setting Items to ${timeUseSettingItems}! (${resp})`);
  }

  async setBatteryModeControl(dc: DATA_CENTER, token: IDeyeToken, deviceSn: string, type: BATTERY_MODE_CONTROL, value: ON_OFF): Promise<IDeyeCommissionResponse> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/order/battery/modeControl',{
      action: value,
      batteryModeType: type,
      deviceSn
    }));

    if(resp.data?.success){
      return resp.data;
    }

    throw new Error(`Error setting Battery Mode Control property ${type} to ${value}! (${resp})`);
  }

  async setBatteryParamater(dc: DATA_CENTER, token: IDeyeToken, deviceSn: string, type: BATTERY_PARAMETER, value: number): Promise<IDeyeCommissionResponse> {
    const resp = await axios.request(this.getPostRequestConfig(dc,token,'/v1.0/order/battery/parameter/update',{
      paramterType: type,
      value: value,
      deviceSn
    }));

    if(resp.data?.success){
      return resp.data;
    }

    throw new Error(`Error setting Battery Parameter property ${type} to ${value}! (${resp})`);
  }
}