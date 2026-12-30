// Keep account validation in sync with the mail relay via the shared-user contract.
export const validEmail = value => typeof value === 'string' && value.length <= 254 &&
  /^[a-zA-Z0-9_+!#$%&'*=/^?{|}~-]+(?:\.[a-zA-Z0-9_+!#$%&'*=/^?{|}~-]+)*@(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/.test(value) && value.indexOf('@') <= 64
