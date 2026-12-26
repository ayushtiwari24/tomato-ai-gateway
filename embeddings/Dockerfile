FROM python:3.11-slim
WORKDIR /srv
RUN pip install --no-cache-dir fastembed==0.6.1
COPY service.py .
ENV HF_HOME=/srv/hf
RUN python -c "from service import model; next(model.embed(['warmup']))"
ENV HF_HUB_OFFLINE=1
EXPOSE 8090
USER 65534
CMD ["python","service.py"]
