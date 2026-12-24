import { createCqrsConnections } from '../../config/cqrs.js';
import ServiceOrderProjectionService, {
  SERVICE_ORDER_PROJECTION_COLLECTIONS,
} from './ServiceOrderProjectionService.js';
import { supervise, waitForStop, stopConsumerChannel } from '../../operations/lifecycle.js';

import {
  SERVICE_ORDER_QUEUE,
  ensureServiceOrderTopology,
} from './serviceOrderMessagingTopology.js';

export { SERVICE_ORDER_QUEUE };
export const SERVICE_ORDER_PARKING_QUEUE =
  'service-orders.projection.parking.v1';
const MAX_GAP_RETRIES = 8;
const RETRY_DELAYS = [1000, 5000, 15000, 30000, 60000, 120000, 300000, 600000];

export class ServiceOrderProjectionConsumer {
  constructor({ connections = createCqrsConnections(), projection } = {}) {
    this.connections = connections;
    this.projection =
      projection ?? new ServiceOrderProjectionService({ connections });
    this.channel = null;
    this.consumerTag = null;
    this.inFlight = new Set();
  }

  async start() {
    if (this.channel) throw new Error('service_order_consumer_already_started');
    const connection = await this.connections.getRabbitConnection();
    const channel = await connection.createConfirmChannel();
    this.channel = channel;
    const channelState = { closed: false };
    this.channelState = channelState;
    channel.once('close', () => { channelState.closed = true; });
    try {
      await ensureServiceOrderTopology(channel);
    await channel.assertExchange('service-orders.parking.v1', 'direct', {
      durable: true,
    });
    await channel.assertExchange('service-orders.retry.v1', 'direct', {
      durable: true,
    });
    await channel.assertQueue(SERVICE_ORDER_PARKING_QUEUE, { durable: true });
    for (const delay of RETRY_DELAYS) {
      const retryQueue = this.retryQueueName(delay);
      await channel.assertQueue(retryQueue, {
        durable: true,
        arguments: {
          'x-queue-type': 'quorum',
          'x-message-ttl': delay,
          'x-dead-letter-exchange': 'service-orders.retry.v1',
          'x-dead-letter-routing-key': SERVICE_ORDER_QUEUE,
        },
      });
    }
    await channel.bindQueue(
      SERVICE_ORDER_QUEUE,
      'service-orders.retry.v1',
      SERVICE_ORDER_QUEUE,
    );
    await channel.bindQueue(
      SERVICE_ORDER_PARKING_QUEUE,
      'service-orders.parking.v1',
      SERVICE_ORDER_PARKING_QUEUE,
    );
    channel.prefetch(20);
    await this.projection.ensureIndexes(
      await this.connections.getMongoDatabase(),
    );
    const subscription = await channel.consume(
      SERVICE_ORDER_QUEUE,
      (message) => {
        if (!message) return;
        const operation = this.handle(channel, message);
        this.inFlight.add(operation);
        void operation.then(
          () => this.inFlight.delete(operation),
          () => { this.inFlight.delete(operation); console.error('ServiceOrder projection delivery failed'); },
        );
      },
      { noAck: false },
    );
    this.consumerTag = subscription.consumerTag;
      return channel;
    } catch (error) {
      await channel.close().catch(() => {});
      if (this.channel === channel) this.channel = null;
      throw error;
    }
  }

  async stop() {
    const channel = this.channel;
    const channelState = this.channelState;
    const consumerTag = this.consumerTag;
    this.channel = null;
    this.consumerTag = null;
    await stopConsumerChannel({ channel, consumerTag, channelState, inFlight: this.inFlight, connections: this.connections });
  }

  async handle(channel, message) {
    if (!message) return;
    let envelope;
    try {
      envelope = JSON.parse(message.content.toString('utf8'));
    } catch (error) {
      return this.park(channel, message, 'INVALID_JSON', error.message);
    }
    let result;
    try {
      result = await this.projection.apply(envelope);
    } catch (error) {
      const retries =
        Number(
          message.properties.headers?.['x-service-order-processing-retries'] ??
            0,
        ) + 1;
      if (retries > MAX_GAP_RETRIES)
        return this.park(channel, message, 'PROJECTION_FAILURE', error.message);
      const delay =
        RETRY_DELAYS[Math.min(retries - 1, RETRY_DELAYS.length - 1)];
      await this.publishConfirmed(
        channel,
        '',
        message.content,
        {
          ...message.properties,
          headers: {
            ...(message.properties.headers ?? {}),
            'x-service-order-processing-retries': retries,
          },
        },
        this.retryQueueName(delay),
      );
      channel.ack(message);
      return { status: 'RETRY', error: error.message };
    }
    if (result.status === 'APPLIED' || result.status === 'DUPLICATE') {
      channel.ack(message);
      return result;
    }
    if (result.status === 'CONFLICT')
      return this.park(
        channel,
        message,
        'VERSION_CONTENT_CONFLICT',
        'Previously applied version has conflicting content',
      );
    if (result.status === 'GAP') {
      const retries =
        Number(
          message.properties.headers?.['x-service-order-gap-retries'] ?? 0,
        ) + 1;
      if (retries > MAX_GAP_RETRIES)
        return this.park(
          channel,
          message,
          'VERSION_GAP',
          `expected ${result.expectedVersion}`,
        );
      const delay =
        RETRY_DELAYS[Math.min(retries - 1, RETRY_DELAYS.length - 1)];
      const retryQueue = this.retryQueueName(delay);
      await this.publishConfirmed(
        channel,
        '',
        message.content,
        {
          ...message.properties,
          headers: {
            ...(message.properties.headers ?? {}),
            'x-service-order-gap-retries': retries,
          },
        },
        retryQueue,
      );
      channel.ack(message);
      return result;
    }
    return this.park(
      channel,
      message,
      result.error ?? 'INVALID_ENVELOPE',
      'Envelope rejected by projection',
    );
  }

  async park(channel, message, code, description) {
    const headers = {
      ...(message.properties.headers ?? {}),
      'x-service-order-error': code,
    };
    await this.publishConfirmed(
      channel,
      'service-orders.parking.v1',
      message.content,
      {
        persistent: true,
        contentType: 'application/json',
        headers: {
          ...headers,
          'x-service-order-error-description': description,
        },
        messageId: message.properties.messageId,
      },
      SERVICE_ORDER_PARKING_QUEUE,
    );
    channel.ack(message);
    return { status: 'PARKED', code, description };
  }

  retryQueueName(delay) {
    return `service-orders.projection.retry.${delay}`;
  }

  publishConfirmed(channel, exchange, content, options, routingKey = '') {
    return new Promise((resolve, reject) => {
      channel.publish(exchange, routingKey, content, options, (error) =>
        error ? reject(error) : resolve(),
      );
    });
  }
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href
) {
  const consumer = new ServiceOrderProjectionConsumer();
  supervise({ name: 'ServiceOrder projection', start: async signal => {
    await consumer.start();
    await waitForStop(signal, consumer.channel);
  }, stop: () => consumer.stop() });
}

export { SERVICE_ORDER_PROJECTION_COLLECTIONS };
