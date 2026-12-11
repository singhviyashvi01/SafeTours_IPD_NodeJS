'use strict';

/**
 * Creating Android notification channels must never stop what comes after it (asking for permission, scheduling a
 * safety prompt, switching zone alerts on). Expo Go 58 cannot create or read channels at all
 * (github.com/expo/expo/issues/53907); Android then shows the notification on expo-notifications' fallback channel.
 * A development build creates them normally.
 *
 * @param {(id:string, options:Object)=>Promise} create
 * @param {Array<[string, Object]>} channels
 * @returns {Promise<string[]>} ids that could not be created. Never rejects.
 */
let reported = false;

async function createChannels(create, channels, report = () => {}) {
  const failed = [];
  for (const [id, options] of channels) {
    try {
      await create(id, options);
    } catch (error) {
      failed.push(id);
      if (!reported) report(`channel "${id}" not created, using the default one: ${error.message}`);
      reported = true;
    }
  }
  return failed;
}

module.exports = { createChannels };
