FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y \
    build-essential wget pkg-config \
    libssl-dev libncurses-dev libnewt-dev libxml2-dev libsqlite3-dev \
    uuid-dev libjansson-dev libedit-dev libsrtp2-dev \
    && rm -rf /var/lib/apt/lists/*

# Build Asterisk 20 LTS from source (ARM64 compatible)
ARG ASTERISK_VERSION=20.18.2
RUN cd /usr/src \
    && wget https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-${ASTERISK_VERSION}.tar.gz \
    && tar xzf asterisk-${ASTERISK_VERSION}.tar.gz \
    && cd asterisk-${ASTERISK_VERSION} \
    && ./configure --with-jansson-bundled \
    && make menuselect.makeopts \
    && menuselect/menuselect \
       --enable res_audiosocket \
       --enable chan_audiosocket \
       --enable codec_ulaw \
       --enable codec_alaw \
       --enable res_http_websocket \
       --enable res_ari \
       --enable res_ari_applications \
       --enable res_stasis \
       --enable res_pjsip \
       --enable res_pjsip_session \
       --enable res_pjsip_registrar \
       --enable res_pjsip_outbound_registration \
       --enable res_pjsip_endpoint_identifier_ip \
       --enable res_pjsip_authenticator_digest \
       menuselect.makeopts \
    && make -j$(nproc) \
    && make install \
    && make samples \
    && rm -rf /usr/src/asterisk*

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 5060/udp
EXPOSE 10000-10100/udp
EXPOSE 8088

ENTRYPOINT ["/entrypoint.sh"]
CMD ["asterisk", "-fvvv"]
